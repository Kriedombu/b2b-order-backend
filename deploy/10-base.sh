#!/usr/bin/env bash
# 바탕 — 쓰는 API · 이미지 저장소(정리 규칙) · 망(서브넷 · Private Google Access · DB 사설 IP 피어링 · run.app 사설 DNS) · 실행 계정
# 다시 돌려도 같은 결과. 비용: 이 단계의 자원은 거의 0(DNS 사설 영역 월 $0.20 — cloud.google.com/dns/pricing · 2026-10-29)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"

log "API 켜기"
gcloud services enable run.googleapis.com sqladmin.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com cloudscheduler.googleapis.com compute.googleapis.com \
  servicenetworking.googleapis.com dns.googleapis.com monitoring.googleapis.com iam.googleapis.com \
  storage.googleapis.com --quiet
ok "API"

log "이미지 저장소 $AR_REPO($REGION)"
quiet gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" ||
  gcloud artifacts repositories create "$AR_REPO" --repository-format=docker --location="$REGION" \
    --description="b2b 이미지(백엔드 · 웹 · 어드민)" --quiet
# 비용 상한 — 이름마다 최근 3판만 남기고 7일 지난 것은 지운다
cat >"${TMPDIR:-/tmp}/b2b-ar-policy.json" <<'JSON'
[
  {"name": "keep-recent", "action": {"type": "Keep"}, "mostRecentVersions": {"keepCount": 3}},
  {"name": "delete-old", "action": {"type": "Delete"}, "condition": {"olderThan": "7d"}}
]
JSON
gcloud artifacts repositories set-cleanup-policies "$AR_REPO" --location="$REGION" \
  --policy="${TMPDIR:-/tmp}/b2b-ar-policy.json" --no-dry-run --quiet >/dev/null
ok "이미지 저장소 · 정리 규칙(최근 3판)"

log "망 $VPC · 서브넷 $SUBNET($SUBNET_RANGE · Private Google Access)"
quiet gcloud compute networks describe "$VPC" ||
  gcloud compute networks create "$VPC" --subnet-mode=custom --quiet
quiet gcloud compute networks subnets describe "$SUBNET" --region="$REGION" ||
  gcloud compute networks subnets create "$SUBNET" --network="$VPC" --region="$REGION" \
    --range="$SUBNET_RANGE" --enable-private-ip-google-access --quiet
gcloud compute networks subnets update "$SUBNET" --region="$REGION" --enable-private-ip-google-access --quiet >/dev/null
ok "망 · 서브넷"

log "DB 사설 IP — private services access(피어링 · 추가 요금 없음 — docs.cloud.google.com/vpc/docs/vpc-peering)"
# 새 프로젝트에서는 서비스 네트워킹의 서비스 계정이 아직 없어 피어링이 인증 오류(COMPUTE_IO_EXTERNAL)로 실패했다(2026-10-29 실측) — 먼저 만든다(beta 구성요소)
gcloud --quiet beta services identity create --service=servicenetworking.googleapis.com >/dev/null 2>&1 || true
quiet gcloud compute addresses describe "$PSA_RANGE" --global ||
  gcloud compute addresses create "$PSA_RANGE" --global --purpose=VPC_PEERING --prefix-length=24 \
    --network="$VPC" --quiet
if ! gcloud services vpc-peerings list --network="$VPC" --format='value(peering)' 2>/dev/null | grep -q servicenetworking; then
  gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com \
    --ranges="$PSA_RANGE" --network="$VPC" --quiet
fi
ok "피어링"

# 프론트 → internal 백엔드: 프론트는 private-ranges-only로 두고 run.app을 private.googleapis.com(199.36.153.8/30 — Private Google Access 주소)으로 푼다
# (docs.cloud.google.com/run/docs/securing/private-networking ③ · all-traffic이면 인터넷으로 나가는 요청에 Cloud NAT가 든다)
log "run.app 사설 DNS 영역 $DNS_ZONE(망 $VPC 안에서만)"
quiet gcloud dns managed-zones describe "$DNS_ZONE" ||
  gcloud dns managed-zones create "$DNS_ZONE" --dns-name=run.app. --visibility=private \
    --networks="$VPC" --description="Cloud Run 기본 주소를 VPC 안에서 Private Google Access로" --quiet
quiet gcloud dns record-sets describe '*.run.app.' --type=A --zone="$DNS_ZONE" ||
  gcloud dns record-sets create '*.run.app.' --type=A --ttl=300 --zone="$DNS_ZONE" \
    --rrdatas=199.36.153.8,199.36.153.9,199.36.153.10,199.36.153.11 --quiet
ok "DNS"

log "실행 계정(환경 · 서비스마다)"
for e in $ENVS; do
  for part in backend web admin job; do sa_ensure "$(sa_name "$e" "$part")" "b2b $e $part 실행"; done
done
sa_ensure "$SA_SCHEDULER" "b2b 예약 작업(Scheduler)"
sa_ensure "$SA_DBSETUP" "b2b DB 준비(관리 계정 — 한 번)"
