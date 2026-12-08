# shellcheck shell=bash
# 배포 도우미 — 있으면 두고 없으면 만든다(다시 돌려도 같은 결과). 비밀 값은 변수 · 파이프로만 다루고 화면 · 로그에 찍지 않는다
# shellcheck disable=SC1091
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

log() { printf '▶ %s\n' "$*"; }
ok() { printf '  ✔ %s\n' "$*"; }
die() { printf '✖ %s\n' "$*" >&2; exit 1; }
# 조용히 돌려 성공 여부만(describe 등)
quiet() { "$@" >/dev/null 2>&1; }

# 비밀 그릇 — 서울에만 둔다
secret_create() {
  quiet gcloud secrets describe "$1" ||
    gcloud secrets create "$1" --replication-policy=user-managed --locations="$REGION" --quiet >/dev/null
}
secret_has_value() {
  [ -n "$(gcloud secrets versions list "$1" --filter='state=ENABLED' --format='value(name)' --limit=1 2>/dev/null)" ]
}
# 무작위 값(64자 hex) — 값이 없을 때만 만든다. 값은 표준 입력으로만 넘긴다
secret_random() {
  secret_create "$1"
  if secret_has_value "$1"; then ok "비밀 $1 — 있음(그대로)"; return; fi
  openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add "$1" --data-file=- --quiet >/dev/null
  ok "비밀 $1 — 무작위로 만듦"
}
# 값 읽기 — $(…) 안에서만 쓴다(명령 인자 · 파이프로 넘김 — 화면에 내지 않는다)
secret_value() { gcloud secrets versions access latest --secret="$1"; }
# 실행 계정에 비밀 하나 읽기만
secret_grant() {
  gcloud secrets add-iam-policy-binding "$1" --member="serviceAccount:$2" \
    --role=roles/secretmanager.secretAccessor --condition=None --quiet >/dev/null
}

sa_ensure() {
  local name="$1" title="$2" i
  # 연달아 만들면 분당 만들기 할당량에 걸린다(429 — 2026-10-29 실측) — 20초 쉬고 세 번까지
  for i in 1 2 3; do
    quiet gcloud iam service-accounts describe "$name@$PROJECT_ID.iam.gserviceaccount.com" && break
    gcloud iam service-accounts create "$name" --display-name="$title" --quiet >/dev/null 2>&1 && break
    [ "$i" = 3 ] && die "실행 계정 ${name}을 만들지 못했다"
    sleep 20
  done
  ok "실행 계정 $name"
}

# 백엔드 이미지 태그 — 빌드 입력(.dockerignore가 들이는 것 + Dockerfile)의 마지막 커밋. 문서 · 배포 스크립트만 커밋해도 태그가 바뀌지 않아 스테이징 · 운영이 같은 이미지를 쓴다
BACKEND_PATHS=(Dockerfile .dockerignore package.json pnpm-lock.yaml pnpm-workspace.yaml src db scripts)
backend_tag() {
  [ -z "$(git -C "$BACKEND_DIR" status --porcelain -- "${BACKEND_PATHS[@]}")" ] || die "백엔드 빌드 입력에 커밋하지 않은 변경이 있다 — 커밋한 소스만 배포한다"
  git -C "$BACKEND_DIR" log -1 --format=%H --abbrev=12 -- "${BACKEND_PATHS[@]}" | cut -c1-12
}
backend_image() { echo "$IMAGE_BASE/backend:$(backend_tag)"; }

# 프론트 이미지 — 빌드 때 값이 환경마다 달라 환경마다 하나
front_repo() { [ "$1" = web ] && echo "$WEB_REPO" || echo "$ADMIN_REPO"; }
front_tag() {
  local e="$1" part="$2" repo
  repo="$(front_repo "$part")"
  [ -f "$repo/Dockerfile" ] || die "$repo/Dockerfile이 없다 — 그 레포에 Dockerfile을 먼저 둔다"
  [ -z "$(git -C "$repo" status --porcelain)" ] || die "$repo 트리가 깨끗하지 않다 — 커밋한 소스만 배포한다"
  echo "$(git -C "$repo" rev-parse --short=12 HEAD)-$e"
}
front_image() { echo "$IMAGE_BASE/$2:$(front_tag "$1" "$2")"; }

# 빌드 로그 — 빌드 인자는 공개 값뿐(DSN · 토스 클라이언트 키 · 주소)이지만 저장소 밖 600 파일로
build_log() {
  local f="${DEPLOY_LOG_DIR:-${TMPDIR:-/tmp}}/b2b-build-$1.log"
  : >"$f"
  chmod 600 "$f"
  echo "$f"
}
image_exists() { quiet gcloud artifacts docker images describe "$1"; }
docker_login() { gcloud auth configure-docker "$AR_HOST" --quiet >/dev/null 2>&1; }

ensure_backend_image() {
  local image log
  image="$(backend_image)"
  if image_exists "$image"; then ok "이미지 있음 $image"; return; fi
  docker_login
  log="$(build_log backend)"
  log "빌드 $image — 로그 $log"
  docker buildx build --platform linux/amd64 --provenance=false -t "$image" --push "$BACKEND_DIR" >"$log" 2>&1 ||
    die "백엔드 빌드 실패 — $log"
  ok "이미지 $image"
}

ensure_front_image() {
  local e="$1" part="$2" repo dsn image log origin args
  repo="$(front_repo "$part")"
  [ "$part" = web ] && dsn="$SEC_SENTRY_WEB" || dsn="$SEC_SENTRY_ADMIN"
  image="$(front_image "$e" "$part")"
  # 태그는 커밋 · 환경뿐 — 빌드 때 박히는 값(DSN · 토스 클라이언트 키 · 주소)만 바꾼 때는 REBUILD=1로 같은 태그를 다시 빌드한다
  if [ "${REBUILD:-0}" != 1 ] && image_exists "$image"; then ok "이미지 있음 $image"; return; fi
  docker_login
  origin="$(run_url "$e" "$part")"
  args=(--build-arg "NEXT_PUBLIC_SENTRY_DSN=$(secret_value "$dsn")" --build-arg "NEXT_PUBLIC_SENTRY_ENVIRONMENT=$(sentry_env "$e")" --build-arg "DEPLOY_ENV=$e")
  if [ "$part" = web ]; then
    args+=(--build-arg "NEXT_PUBLIC_TOSS_CLIENT_KEY=$(secret_value "$SEC_TOSS_CLIENT")" --build-arg "NEXT_PUBLIC_SITE_URL=$origin")
  fi
  log="$(build_log "$part-$e")"
  log "빌드 $image — 로그 $log"
  docker buildx build --platform linux/amd64 --provenance=false "${args[@]}" -t "$image" --push "$repo" >"$log" 2>&1 ||
    die "$part 빌드 실패 — $log"
  ok "이미지 $image"
}

# Cloud SQL 사설 IP
sql_ip() { gcloud sql instances describe "$SQL_INSTANCE" --format='value(ipAddresses[0].ipAddress)'; }
