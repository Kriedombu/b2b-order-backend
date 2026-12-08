#!/usr/bin/env bash
# 지우기 — deploy/10-80이 만든 자원만, 만든 역순으로. 이름은 env.sh에서만 온다(다른 자원은 건드리지 않는다)
# 기본은 보기만(무엇이 남아 있는지 · 지울 것) — 실제로 지우려면: bash deploy/99-teardown.sh --delete <프로젝트 ID>(local.env의 PROJECT_ID와 같아야)
# 지우면 되돌릴 수 없다 — DB · 덤프 · 사진 · 비밀 값이 모두 사라진다. 운영 주체가 지우기로 정한 뒤에만 돌린다(남길지 내릴지는 사람이 정한다)
# 남기는 것: 데모가 읽는 비밀 5개(토스 테스트 키 둘 · Sentry DSN 셋 — ALL_SECRETS=1이면 이것도) · 프로젝트 자체 · 켠 API(요금 없음) · 사람이 만든 예산 알림 · gcloud 설정. 프로젝트를 통째로 지우려면 사람이 콘솔에서(30일 안 복구 가능 — 공식 문서)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"

mode=show
if [ "${1:-}" = --delete ]; then
  [ "${2:-}" = "$PROJECT_ID" ] || die "지우려면 --delete 다음에 프로젝트 ID($PROJECT_ID)를 그대로 적는다"
  mode=delete
fi

found=0
# 있으면 「남음」을 찍고, delete 모드면 지운다 — 이름 · 확인 명령 · 지우기 명령
step() {
  local label="$1" check="$2" del="$3"
  if eval "$check" >/dev/null 2>&1; then
    found=$((found + 1))
    if [ "$mode" = delete ]; then
      eval "$del" >/dev/null 2>&1 && ok "지움 $label" || printf '  ✖ 지우기 실패 %s — 다시 돌린다\n' "$label"
    else
      printf '  · 남음 %s\n' "$label"
    fi
  fi
}
R="--region=$REGION --quiet"

log "가동 검사 · 알림(80 — 이름에 b2b가 든 것 전부 · 일부러 실패시킨 임시 검사 포함)"
for pol in $(gcloud monitoring policies list --filter='displayName:"b2b"' --format='value(name)' 2>/dev/null); do
  step "알림 정책 $pol" "true" "gcloud monitoring policies delete $pol --quiet"
done
for up in $(gcloud monitoring uptime list-configs --filter='displayName:"b2b"' --format='value(name)' 2>/dev/null); do
  step "가동 검사 ${up##*/}" "true" "gcloud monitoring uptime delete ${up##*/} --quiet"
done
ch="$(gcloud beta monitoring channels list --filter='displayName="b2b 알림"' --format='value(name)' --limit=1 2>/dev/null)"
if [ -n "$ch" ]; then step "알림 채널 「b2b 알림」" "true" "gcloud beta monitoring channels delete $ch --force --quiet"; fi

log "예약 작업(70)"
for e in $ENVS; do
  for j in expire daily-run; do
    step "Scheduler $(svc "$e" "$j")" "gcloud scheduler jobs describe $(svc "$e" "$j") --location=$REGION" \
      "gcloud scheduler jobs delete $(svc "$e" "$j") --location=$REGION --quiet"
  done
done

log "Cloud Run 서비스 · Job(50 · 60)"
for e in $ENVS; do
  for part in web admin backend; do
    step "서비스 $(svc "$e" "$part")" "gcloud run services describe $(svc "$e" "$part") $R" "gcloud run services delete $(svc "$e" "$part") $R"
  done
  for j in migrate daily drill ops; do
    step "Job $(svc "$e" "$j")" "gcloud run jobs describe $(svc "$e" "$j") $R" "gcloud run jobs delete $(svc "$e" "$j") $R"
  done
done
step "Job b2b-db-setup" "gcloud run jobs describe b2b-db-setup $R" "gcloud run jobs delete b2b-db-setup $R"

log "Cloud SQL(30 — 지우기 보호를 풀고 지움 · 자동 백업도 함께 사라진다 — 공식 문서. 남기려면 FINAL_BACKUP=1)"
if quiet gcloud sql instances describe "$SQL_INSTANCE"; then
  found=$((found + 1))
  if [ "$mode" = delete ]; then
    gcloud sql instances patch "$SQL_INSTANCE" --no-deletion-protection --quiet >/dev/null
    if [ "${FINAL_BACKUP:-0}" = 1 ]; then
      gcloud sql instances delete "$SQL_INSTANCE" --enable-final-backup --final-backup-retention-days=30 --quiet >/dev/null
    else
      gcloud sql instances delete "$SQL_INSTANCE" --quiet >/dev/null
    fi
    # 실패한 채 비밀 · 버킷을 지우면 접속 정보 · 덤프만 사라지고 인스턴스는 남아 과금된다 — 사라진 것을 확인할 때까지 뒤로 가지 않는다
    if quiet gcloud sql instances describe "$SQL_INSTANCE"; then die "Cloud SQL이 아직 있다 — 비밀 · 버킷 · 망을 지우지 않고 멈춘다. 몇 분 뒤 다시"; fi
    ok "지움 Cloud SQL $SQL_INSTANCE"
  else
    printf '  · 남음 Cloud SQL %s\n' "$SQL_INSTANCE"
  fi
fi

log "이미지 저장소(10 — 안의 이미지 모두)"
step "Artifact Registry $AR_REPO" "gcloud artifacts repositories describe $AR_REPO --location=$REGION" \
  "gcloud artifacts repositories delete $AR_REPO --location=$REGION --quiet"

log "버킷(40 — 안의 사진 · 덤프 모두)"
for b in "$(image_bucket stg)" "$(image_bucket prod)" "$DUMP_BUCKET"; do
  step "버킷 gs://$b" "gcloud storage buckets describe gs://$b" "gcloud storage rm -r gs://$b --quiet"
done

log "비밀(20 · 30 · 사람이 넣은 것 포함 — 이름이 b2b-로 시작하는 것만)"
# 데모(Vercel)가 다시 넣을 때 읽는 값은 남긴다 — 데모 비밀을 다시 넣을 때 토스 테스트 키 · Sentry DSN을 여기서 읽을 수 있다.
# 이것까지 지우려면 ALL_SECRETS=1
KEEP_SECRETS=" $SEC_TOSS_SECRET $SEC_TOSS_CLIENT $SEC_SENTRY_BACKEND $SEC_SENTRY_WEB $SEC_SENTRY_ADMIN "
for s in $(gcloud secrets list --filter='name~^projects/[^/]+/secrets/b2b-' --format='value(name.basename())' 2>/dev/null); do
  if [ "${ALL_SECRETS:-0}" != 1 ] && [[ "$KEEP_SECRETS" == *" $s "* ]]; then
    printf '  · 남김 비밀 %s(데모가 읽음)\n' "$s"
    continue
  fi
  step "비밀 $s" "true" "gcloud secrets delete $s --quiet"
done

log "망(10 — DNS · 피어링 · 범위 · 서브넷 · VPC 순서. 서브넷은 Cloud Run 서비스를 지운 뒤 1-2시간 기다려야 지워진다 — docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc · 실패하면 그때 다시)"
step "DNS 기록 *.run.app" "gcloud dns record-sets describe '*.run.app.' --type=A --zone=$DNS_ZONE" \
  "gcloud dns record-sets delete '*.run.app.' --type=A --zone=$DNS_ZONE --quiet"
step "DNS 영역 $DNS_ZONE" "gcloud dns managed-zones describe $DNS_ZONE" "gcloud dns managed-zones delete $DNS_ZONE --quiet"
step "피어링(servicenetworking)" \
  "gcloud services vpc-peerings list --network=$VPC --format='value(peering)' | grep -q servicenetworking" \
  "gcloud services vpc-peerings delete --service=servicenetworking.googleapis.com --network=$VPC --quiet"
step "PSA 범위 $PSA_RANGE" "gcloud compute addresses describe $PSA_RANGE --global" "gcloud compute addresses delete $PSA_RANGE --global --quiet"
step "서브넷 $SUBNET" "gcloud compute networks subnets describe $SUBNET --region=$REGION" \
  "gcloud compute networks subnets delete $SUBNET --region=$REGION --quiet"
step "VPC $VPC" "gcloud compute networks describe $VPC" "gcloud compute networks delete $VPC --quiet"

log "실행 계정(10)"
for e in $ENVS; do
  for part in backend web admin job; do
    step "실행 계정 $(sa_name "$e" "$part")" "gcloud iam service-accounts describe $(sa "$e" "$part")" \
      "gcloud iam service-accounts delete $(sa "$e" "$part") --quiet"
  done
done
for n in "$SA_SCHEDULER" "$SA_DBSETUP"; do
  step "실행 계정 $n" "gcloud iam service-accounts describe $n@$PROJECT_ID.iam.gserviceaccount.com" \
    "gcloud iam service-accounts delete $n@$PROJECT_ID.iam.gserviceaccount.com --quiet"
done

if [ "$mode" = delete ]; then
  log "끝 — 다시 돌려 「남음」이 없는지 본다(서브넷 · VPC는 1-2시간 뒤 한 번 더 돌려야 한다 · 그때까지 요금은 없다)"
else
  log "보기만 — 남은 자원 ${found}개. 지우려면: bash deploy/99-teardown.sh --delete $PROJECT_ID"
fi
