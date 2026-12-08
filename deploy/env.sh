# shellcheck shell=bash
# shellcheck disable=SC2034 # 여기 변수는 다른 deploy/*.sh가 쓴다
# 배포 변수 — 이 파일 하나(비밀 값 없음 · 커밋함). 사람마다 다른 값(프로젝트 · 메일 웹 앱 주소 · 알림 주소)은 deploy/local.env(커밋 안 함 — local.env.example)
# 모든 deploy/*.sh가 맨 위에서 읽는다. 이름을 바꾸면 이미 만든 자원과 어긋난다 — 바꾸지 않는다
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$DEPLOY_DIR/.." && pwd)"
# shellcheck disable=SC1091
[ -f "$DEPLOY_DIR/local.env" ] && source "$DEPLOY_DIR/local.env"
: "${PROJECT_ID:?deploy/local.env에 PROJECT_ID를 적는다(local.env.example)}"
export CLOUDSDK_CORE_PROJECT="$PROJECT_ID"

REGION=asia-northeast3
ENVS="stg prod"

# 두 프론트 레포(읽기 · 빌드만)
WEB_REPO="${WEB_REPO:-$BACKEND_DIR/../b2b-order-web}"
ADMIN_REPO="${ADMIN_REPO:-$BACKEND_DIR/../b2b-order-admin}"

# 이미지 저장소(Artifact Registry) — 하나 · 최근 판만 남김(40-… 정리 규칙)
AR_REPO=b2b
AR_HOST="$REGION-docker.pkg.dev"
IMAGE_BASE="$AR_HOST/$PROJECT_ID/$AR_REPO"

# 망 — 서브넷은 Cloud Run Direct VPC egress(서비스 · Job) · Private Google Access · DB 사설 IP는 private services access(피어링)
VPC=b2b-vpc
SUBNET=b2b-run
SUBNET_RANGE=10.10.0.0/24
PSA_RANGE=b2b-psa
DNS_ZONE=b2b-run-app

# DB — 인스턴스 하나에 환경마다 DB(D2 나)
SQL_INSTANCE=b2b-pg
SQL_TIER=db-f1-micro
SQL_DISK_GB=10
# 자동 백업 시각(UTC) — 03:00 KST
SQL_BACKUP_UTC=18:00

# 버킷 — 사진은 환경마다 · 덤프는 하나(보관 일수 < 사진 삭제 유예 8일 — src/images.ts DELETE_GRACE_MS)
DUMP_BUCKET="$PROJECT_ID-b2b-dumps"
DUMP_KEEP_DAYS=6
image_bucket() { echo "$PROJECT_ID-b2b-$1-images"; }

# 이름 — <환경>: stg · prod
svc() { echo "b2b-$1-$2"; }                                       # 서비스 · Job: backend web admin migrate daily drill ops
sa_name() { echo "b2b-$1-$2"; }                                   # 실행 계정: backend web admin job
sa() { echo "$(sa_name "$1" "$2")@$PROJECT_ID.iam.gserviceaccount.com"; }
db_name() { echo "b2b_$1"; }
db_role() { echo "b2b_$1_app"; }
sentry_env() { [ "$1" = prod ] && echo production || echo staging; }
# 비밀 이름 — 값은 Secret Manager에만
sec() { echo "b2b-$1-$2"; }                                       # 환경마다: database-url internal-web internal-admin job
SEC_SQL_ADMIN=b2b-sql-admin-url
SEC_MAIL=b2b-mail-secret
SEC_TOSS_SECRET=b2b-toss-secret-key
SEC_TOSS_CLIENT=b2b-toss-client-key
SEC_SENTRY_BACKEND=b2b-sentry-dsn-backend
SEC_SENTRY_WEB=b2b-sentry-dsn-web
SEC_SENTRY_ADMIN=b2b-sentry-dsn-admin
SA_SCHEDULER=b2b-scheduler
SA_DBSETUP=b2b-dbsetup

# 공개 주소 — Cloud Run 기본 주소는 https://<서비스>-<프로젝트 번호>.<지역>.run.app(서비스를 만들기 전에 정해진다)
project_number() { gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)'; }
run_url() { echo "https://$(svc "$1" "$2")-${PROJECT_NUMBER:?}.$REGION.run.app"; }

# 서비스 크기 · 비용 상한 — 최소 0대 · 최대 2대
RUN_MAX=2
# 백엔드 프로세스당 DB 연결 상한 — 인스턴스 하나에 두 환경 · 2대씩 = 12. db-f1-micro max_connections 25 · Job만 돈 때 사용 13(시스템 포함 — ops status 2026-11-06 실측)
DB_POOL_MAX=3
