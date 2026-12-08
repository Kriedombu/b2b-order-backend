#!/usr/bin/env bash
# 백엔드 — 이미지(로컬 소스 · amd64) → DB 준비 Job(한 번 — 다시 돌려도 같음) → 마이그레이션 Job 실행 → 서비스(ingress internal) → 매일 Job · 복구 실연 Job · 운영 명령 Job
# 사용: deploy/50-backend.sh <stg|prod> — 스테이징 먼저. 순서: 45 이미지 → DB 켜기 → 50(마이그레이션 → 백엔드) → 55 시드 → 60 두 프론트 → deploy/check.mjs → 70 → 80
# Job은 HOST=127.0.0.1(듣지 않는다 — 배포 형태 가드는 서비스만) · Direct VPC egress private-ranges-only(DB 사설 IP)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
e="${1:?환경 stg 또는 prod}"
case "$e" in stg | prod) ;; *) die "환경은 stg · prod" ;; esac
: "${MAIL_URL:?deploy/local.env에 MAIL_URL(Apps Script 웹 앱 주소)}"
PROJECT_NUMBER="$(project_number)"
export PROJECT_NUMBER

ensure_backend_image
image="$(backend_image)"

net=(--region="$REGION" --network="$VPC" --subnet="$SUBNET" --vpc-egress=private-ranges-only)
web_origin="$(run_url "$e" web)"
admin_origin="$(run_url "$e" admin)"
bucket="$(image_bucket "$e")"

log "비밀 읽기 권한(실행 계정마다 자기 것만)"
for k in database-url internal-web internal-admin job; do secret_grant "$(sec "$e" "$k")" "$(sa "$e" backend)"; done
for s in "$SEC_MAIL" "$SEC_TOSS_SECRET" "$SEC_SENTRY_BACKEND"; do secret_grant "$s" "$(sa "$e" backend)"; done
for s in "$(sec "$e" database-url)" "$SEC_MAIL" "$SEC_SENTRY_BACKEND"; do secret_grant "$s" "$(sa "$e" job)"; done
ok "권한"

log "DB 준비 Job b2b-db-setup(관리 계정 — 두 환경의 역할 · DB · PUBLIC 접속 거둠)"
gcloud run jobs deploy b2b-db-setup --image="$image" "${net[@]}" \
  --service-account="$SA_DBSETUP@$PROJECT_ID.iam.gserviceaccount.com" \
  --command=node --args=scripts/db-setup.ts \
  --set-env-vars='^##^HOST=127.0.0.1##DB_SETUP=["STG_DATABASE_URL","PROD_DATABASE_URL"]' \
  --set-secrets="ADMIN_DATABASE_URL=$SEC_SQL_ADMIN:latest,STG_DATABASE_URL=$(sec stg database-url):latest,PROD_DATABASE_URL=$(sec prod database-url):latest" \
  --max-retries=0 --task-timeout=300 --memory=512Mi --quiet >/dev/null
gcloud run jobs execute b2b-db-setup --region="$REGION" --wait --quiet >/dev/null
ok "DB 준비"

job_common=(--image="$image" "${net[@]}" --service-account="$(sa "$e" job)" --memory=1Gi --cpu=1 --quiet)
log "마이그레이션 Job $(svc "$e" migrate) — 실행"
gcloud run jobs deploy "$(svc "$e" migrate)" "${job_common[@]}" \
  --command=node --args=db/migrate.ts \
  --set-env-vars=HOST=127.0.0.1 --set-secrets="DATABASE_URL=$(sec "$e" database-url):latest" \
  --max-retries=0 --task-timeout=300 >/dev/null
gcloud run jobs execute "$(svc "$e" migrate)" --region="$REGION" --wait --quiet >/dev/null
ok "마이그레이션"

log "서비스 $(svc "$e" backend) — ingress internal(직접 주소 막기 둘째 겹) · 최소 0 · 최대 $RUN_MAX"
gcloud run deploy "$(svc "$e" backend)" --image="$image" "${net[@]}" \
  --service-account="$(sa "$e" backend)" --ingress=internal --allow-unauthenticated \
  --min-instances=0 --max-instances="$RUN_MAX" --cpu=1 --memory=512Mi --concurrency=40 --timeout=60 \
  --cpu-boost \
  --set-env-vars="DB_POOL_MAX=$DB_POOL_MAX,EXPIRE_JOB=0,IMAGE_SWEEP=0,STORAGE=gcs,IMAGE_BUCKET=$bucket,WEB_ORIGIN=$web_origin,ADMIN_ORIGIN=$admin_origin,MAIL_URL=$MAIL_URL,SENTRY_ENVIRONMENT=$(sentry_env "$e")" \
  --set-secrets="DATABASE_URL=$(sec "$e" database-url):latest,INTERNAL_SECRET_WEB=$(sec "$e" internal-web):latest,INTERNAL_SECRET_ADMIN=$(sec "$e" internal-admin):latest,JOB_SECRET=$(sec "$e" job):latest,MAIL_SECRET=$SEC_MAIL:latest,TOSS_SECRET_KEY=$SEC_TOSS_SECRET:latest,SENTRY_DSN=$SEC_SENTRY_BACKEND:latest" \
  --quiet >/dev/null
ok "백엔드 $(run_url "$e" backend)"

log "매일 Job $(svc "$e" daily) — 덤프 → 버킷 $DUMP_BUCKET → (성공한 날만) 사진 정리"
gcloud run jobs deploy "$(svc "$e" daily)" "${job_common[@]}" \
  --command=sh --args=-c,"node scripts/db-backup.ts && node scripts/image-sweep.ts" \
  --set-env-vars="HOST=127.0.0.1,BACKUP_BUCKET=$DUMP_BUCKET,STORAGE=gcs,IMAGE_BUCKET=$bucket,SENTRY_ENVIRONMENT=$(sentry_env "$e")" \
  --set-secrets="DATABASE_URL=$(sec "$e" database-url):latest,SENTRY_DSN=$SEC_SENTRY_BACKEND:latest" \
  --max-retries=1 --task-timeout=900 >/dev/null
ok "매일 Job"

log "복구 실연 Job $(svc "$e" drill) — 실행 때 --args로 덤프(gs://…) · 같은 계정의 $(db_name "$e")_drill"
gcloud run jobs deploy "$(svc "$e" drill)" "${job_common[@]}" \
  --command=node --args=scripts/db-restore-drill.ts \
  --set-env-vars="HOST=127.0.0.1,RESTORE_DRILL_DB=$(db_name "$e")_drill,DRILL_IMAGE_BASE=https://storage.googleapis.com/$bucket" \
  --set-secrets="DATABASE_URL=$(sec "$e" database-url):latest" \
  --max-retries=0 --task-timeout=900 >/dev/null
ok "복구 실연 Job"

log "운영 명령 Job $(svc "$e" ops) — 실행 때 --args=scripts/ops.ts,<명령>,… · --update-env-vars=OPS_ACTOR=<gcloud 계정>(시드는 --args=src/seed.ts · SEED_CONFIRM=<DB 이름> — 사진은 버킷에)"
gcloud run jobs deploy "$(svc "$e" ops)" "${job_common[@]}" \
  --command=node --args=scripts/ops.ts \
  --set-env-vars="HOST=127.0.0.1,WEB_ORIGIN=$web_origin,ADMIN_ORIGIN=$admin_origin,MAIL_URL=$MAIL_URL,STORAGE=gcs,IMAGE_BUCKET=$bucket,SENTRY_ENVIRONMENT=$(sentry_env "$e")" \
  --set-secrets="DATABASE_URL=$(sec "$e" database-url):latest,MAIL_SECRET=$SEC_MAIL:latest,SENTRY_DSN=$SEC_SENTRY_BACKEND:latest" \
  --max-retries=0 --task-timeout=300 >/dev/null
ok "운영 명령 Job"
