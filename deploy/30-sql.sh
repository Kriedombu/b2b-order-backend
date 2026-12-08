#!/usr/bin/env bash
# DB — Cloud SQL PostgreSQL 18 · Enterprise 판 · db-f1-micro · 서울 · 사설 IP만 · 자동 백업(7개) · PITR 7일 · 암호화 연결만 · 지우기 보호
# 만들기는 오래 걸린다 → --async로 시작하고 작업마다 gcloud sql operations wait(8분 — 실행기 한 명령 10분 안). PG 18 + db-f1-micro가 안 되면 여기서 멈춘다(D7 — 사람에게 다시 묻는다)
# 그다음: 관리 계정(postgres) 비밀번호 · 환경마다 DB 주소 비밀(무작위 비밀번호) → DB 준비 Job(scripts/db-setup.ts — 역할 · DB · PUBLIC 접속 거둠)
# 자동 REST API 닫기는 해당 없음 — Cloud SQL은 표 위에 자동 REST API를 열지 않는다
# 요금: db-f1-micro $0.0137/h(약 $10.0/월) · SSD $0.221/GiB-월 · 백업 $0.104/GiB-월(cloud.google.com/sql/pricing · 서울 · 2026-10-29)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"

wait_ops() {
  local op
  for op in $(gcloud sql operations list --instance="$SQL_INSTANCE" --filter='status!=DONE' --format='value(name)' 2>/dev/null); do
    gcloud sql operations wait "$op" --timeout=480 --quiet >/dev/null
  done
}

log "인스턴스 $SQL_INSTANCE"
if ! quiet gcloud sql instances describe "$SQL_INSTANCE"; then
  gcloud sql instances create "$SQL_INSTANCE" \
    --database-version=POSTGRES_18 --edition=ENTERPRISE --tier="$SQL_TIER" \
    --region="$REGION" --network="projects/$PROJECT_ID/global/networks/$VPC" --no-assign-ip \
    --storage-type=SSD --storage-size="$SQL_DISK_GB" --no-storage-auto-increase \
    --backup-start-time="$SQL_BACKUP_UTC" --retained-backups-count=7 \
    --enable-point-in-time-recovery --retained-transaction-log-days=7 \
    --ssl-mode=ENCRYPTED_ONLY --deletion-protection --async --quiet
fi
wait_ops
state="$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(state)')"
[ "$state" = RUNNABLE ] || die "인스턴스 상태 $state — 아직이면 이 스크립트를 다시 돌린다(작업을 기다린다)"
ip="$(sql_ip)"
ok "인스턴스 RUNNABLE · 사설 IP 하나 · 판 $(gcloud sql instances describe "$SQL_INSTANCE" --format='value(databaseVersion,settings.edition,settings.tier)')"

log "관리 계정 postgres — 무작위 비밀번호 → 주소 비밀 $SEC_SQL_ADMIN"
secret_create "$SEC_SQL_ADMIN"
if ! secret_has_value "$SEC_SQL_ADMIN"; then
  pw="$(openssl rand -hex 32)"
  # 비밀번호는 명령줄에 싣지 않는다 — gcloud --prompt-for-password는 표준 입력을 읽지 않았다(「Missing user password」 — 2026-10-29 실측).
  # Cloud SQL Admin API users.update를 직접: 본문은 표준 입력 · 토큰은 600 임시 파일(curl -H @파일)
  hdr="$(mktemp)"; chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\nContent-Type: application/json\n' "$(gcloud auth print-access-token)" >"$hdr"
  printf '{"name":"postgres","password":"%s"}' "$pw" |
    curl -sS -f -o /dev/null -X PUT -H "@$hdr" --data-binary @- \
      "https://sqladmin.googleapis.com/v1/projects/$PROJECT_ID/instances/$SQL_INSTANCE/users?name=postgres" ||
    { rm -f "$hdr"; die "관리 계정 비밀번호 바꾸기 실패"; }
  rm -f "$hdr"
  printf 'postgres://postgres:%s@%s:5432/postgres?sslmode=require' "$pw" "$ip" |
    gcloud secrets versions add "$SEC_SQL_ADMIN" --data-file=- --quiet >/dev/null
  unset pw
  wait_ops
  ok "관리 계정 비밀번호 · 주소 비밀"
else ok "관리 계정 — 있음(그대로)"; fi

log "환경마다 DB 주소 비밀(앱 역할 · 무작위 비밀번호 — 역할과 DB는 DB 준비 Job이 만든다)"
for e in $ENVS; do
  s="$(sec "$e" database-url)"
  secret_create "$s"
  if secret_has_value "$s"; then ok "$s — 있음(그대로)"; continue; fi
  pw="$(openssl rand -hex 32)"
  printf 'postgres://%s:%s@%s:5432/%s?sslmode=require' "$(db_role "$e")" "$pw" "$ip" "$(db_name "$e")" |
    gcloud secrets versions add "$s" --data-file=- --quiet >/dev/null
  unset pw
  ok "$s — 만듦"
done

log "비밀 읽기 권한"
secret_grant "$SEC_SQL_ADMIN" "$SA_DBSETUP@$PROJECT_ID.iam.gserviceaccount.com"
for e in $ENVS; do
  secret_grant "$(sec "$e" database-url)" "$SA_DBSETUP@$PROJECT_ID.iam.gserviceaccount.com"
done
ok "권한"
# DB 준비 Job은 백엔드 이미지가 있어야 한다 — 50-backend.sh가 이미지를 올린 뒤 그 스크립트 안에서 돈다(run_db_setup)
