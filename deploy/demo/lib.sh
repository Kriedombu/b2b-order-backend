# shellcheck shell=bash
# 데모 실행기 공용(10- · 20- · 30- · 40-*.sh가 source한다) — 값은 모두 환경 변수로 받는다(계정 · 팀 · 프로젝트 이름을 파일에 두지 않는다)
#   VERCEL_ACCOUNT      vercel whoami로 확인할 Vercel 계정 이름(필수 — 10 · 20)
#   VERCEL_SCOPE        세 프로젝트를 둘 Vercel 팀 slug(필수 — 10 · 20)
#   DEMO_PROJECT_PREFIX Vercel 프로젝트 이름 앞부분(기본 b2b-demo → b2b-demo-backend · b2b-demo-web · b2b-demo-admin)
#   WEB_REPO · ADMIN_REPO 두 프론트 레포 폴더(기본 형제 ../b2b-order-web · ../b2b-order-admin)
#   SUPABASE_POOLER_REGION Supabase 풀러 지역(기본 ap-northeast-2 — 서울)
# 비밀 값은 화면 · 파일 · 셸 기록에 남기지 않는다: 클립보드(pbpaste)가 있으면 읽자마자 비우고, 없으면 터미널에서 보이지 않게 받는다
set -u
DEMO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND="$(cd "$DEMO_DIR/../.." && pwd)"
WRANGLER="wrangler@4.163.0"
PREFIX="${DEMO_PROJECT_PREFIX:-b2b-demo}"
POOLER_REGION="${SUPABASE_POOLER_REGION:-ap-northeast-2}"
WORKER_CONFIG="$DEMO_DIR/worker/wrangler.toml"
export PATH="$HOME/.docker/bin:$PATH"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
end() { printf '\n%s\n' "$1"; exit "${2:-0}"; }
has_clipboard() { command -v pbpaste >/dev/null 2>&1 && command -v pbcopy >/dev/null 2>&1; }
clear_clipboard() { if has_clipboard; then printf '' | pbcopy; fi; }
die() { clear_clipboard; end "✖ $1" 1; }

# 필수 환경 변수 — 없으면 멈춘다. $1 이름 · $2 설명
need() { [ -n "${!1:-}" ] || end "✖ 환경 변수 $1 이 없다 — $2" 1; }

# 비밀 값 하나 받기 — $1 안내 · $2 맞아야 할 꼴(정규식) · $3 꼴이 틀릴 때 안내. 결과는 CLIP
clip() {
  local v
  if has_clipboard; then
    printf '\n%s\n복사했으면 Enter: ' "$1"; read -r _
    v="$(pbpaste | tr -d '\r\n')"; printf '' | pbcopy
  else
    printf '\n%s\n붙여 넣고 Enter(화면에 보이지 않는다): ' "$1"; read -rs v; printf '\n'
    v="$(printf '%s' "$v" | tr -d '\r\n')"
  fi
  [ -n "$v" ] || die "값이 비었다 — 이 실행기를 다시 돌린다"
  [[ "$v" =~ \[YOUR-PASSWORD\] ]] && die "주소에 [YOUR-PASSWORD]가 그대로다 — DB 비밀번호로 바꿔 넣는다"
  [[ "$v" =~ $2 ]] || die "$3"
  CLIP="$v"
}

# Supabase 풀러 주소 꼴 — $1 포트(세션 5432 · 트랜잭션 6543)
pooler_re() { printf '^postgres(ql)?://postgres\\.[a-z0-9]+:.+@aws-[0-9]+-%s\\.pooler\\.supabase\\.com:%s/postgres$' "$POOLER_REGION" "$1"; }

# Vercel 계정 · 팀 확인
check_vercel() {
  need VERCEL_ACCOUNT "vercel whoami로 확인할 계정 이름"
  need VERCEL_SCOPE "세 프로젝트를 둘 Vercel 팀 slug"
  [ "$(vercel whoami 2>/dev/null | tail -1)" = "$VERCEL_ACCOUNT" ] ||
    die "Vercel 계정이 $VERCEL_ACCOUNT 이 아니다($(vercel whoami 2>/dev/null | tail -1)) — deploy/demo/10-login.sh를 먼저"
  vercel teams ls 2>&1 | grep -qw "$VERCEL_SCOPE" || die "Vercel 팀 $VERCEL_SCOPE 이 보이지 않는다 — deploy/demo/10-login.sh를 다시"
}
cf_logged_in() { npx --yes "$WRANGLER" whoami 2>&1 | grep -q "You are logged in"; }
