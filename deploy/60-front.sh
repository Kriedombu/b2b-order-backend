#!/usr/bin/env bash
# 프론트 — 사용자 웹 · 어드민. 그 레포의 Dockerfile(그 레포에 있다)을 로컬 소스에서 amd64로 빌드 → 서비스(공개 · 최소 0 · 최대 2)
# 사용: deploy/60-front.sh <stg|prod> <web|admin> — 백엔드(50-backend.sh) 다음. 빌드 때 박히는 값(NEXT_PUBLIC_*)은 환경마다 따로 빌드한다 — 값이 바뀌면 다시 빌드
# 백엔드로 가는 길: Direct VPC egress private-ranges-only + run.app 사설 DNS(10-base.sh) → internal 백엔드. 실행 때 값: API_BACKEND_URL · INTERNAL_SECRET(표면 비밀 — 그 표면 값만)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
e="${1:?환경 stg 또는 prod}"
part="${2:?web 또는 admin}"
case "$e" in stg | prod) ;; *) die "환경은 stg · prod" ;; esac
case "$part" in
  web) secret="$(sec "$e" internal-web)" ;;
  admin) secret="$(sec "$e" internal-admin)" ;;
  *) die "web · admin" ;;
esac
PROJECT_NUMBER="$(project_number)"
export PROJECT_NUMBER
origin="$(run_url "$e" "$part")"
ensure_front_image "$e" "$part"
image="$(front_image "$e" "$part")"

secret_grant "$secret" "$(sa "$e" "$part")"
log "서비스 $(svc "$e" "$part") — 공개 · 백엔드 $(run_url "$e" backend)"
gcloud run deploy "$(svc "$e" "$part")" --image="$image" --region="$REGION" \
  --network="$VPC" --subnet="$SUBNET" --vpc-egress=private-ranges-only \
  --service-account="$(sa "$e" "$part")" --ingress=all --allow-unauthenticated \
  --min-instances=0 --max-instances="$RUN_MAX" --cpu=1 --memory=1Gi --concurrency=40 --timeout=60 --cpu-boost \
  --set-env-vars="API_BACKEND_URL=$(run_url "$e" backend)" \
  --set-secrets="INTERNAL_SECRET=$secret:latest" --quiet >/dev/null
ok "$part $origin"
