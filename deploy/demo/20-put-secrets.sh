#!/bin/bash
# 데모 2단계 — 비밀 값을 화면 · 파일 · 셸 기록에 남기지 않고 Vercel 세 프로젝트 · Cloudflare Worker에 넣는다(docs/데모-배포.md 3 · 11절)
#   값의 출처: 대시보드에서 복사 — Supabase · 토스페이먼츠(테스트 키) · Sentry(DSN) · 무작위(직접 주소 막기 · 작업 비밀)
#   하는 일: Vercel 프로젝트 셋 만들기 · 연결 → Supabase 마이그레이션(세션 풀러 5432) · 사진 버킷 → 비밀 환경 변수 → Worker 비밀
#   비밀이 아닌 값(데모 모드 · 주소 · 체험 비밀번호 등)은 따로 넣는다(docs/데모-배포.md 3절). 다시 돌려도 된다(같은 이름은 지우고 다시 넣음 · 무작위 값은 새로 — 세 곳이 함께 바뀜)
# 쓰기: VERCEL_ACCOUNT=<계정> VERCEL_SCOPE=<팀 slug> [DEMO_PROJECT_PREFIX=b2b-demo] [WEB_REPO=…] [ADMIN_REPO=…] bash deploy/demo/20-put-secrets.sh
# shellcheck source=deploy/demo/lib.sh
source "$(dirname "$0")/lib.sh"
WEB="$(cd "${WEB_REPO:-$BACKEND/../b2b-order-web}" && pwd)" || end "✖ 사용자 웹 레포가 없다(WEB_REPO)" 1
ADMIN="$(cd "${ADMIN_REPO:-$BACKEND/../b2b-order-admin}" && pwd)" || end "✖ 어드민 레포가 없다(ADMIN_REPO)" 1
PUBLIC_FILE="$DEMO_DIR/공개값.txt"

# Vercel 환경 변수(production) — 같은 이름은 지우고 다시 넣는다. $1 레포 폴더 · $2 이름 · 값은 표준 입력
#   CLI는 NEXT_PUBLIC_ + 비밀처럼 보이는 이름(…KEY · …DSN · …PASSWORD)을 「공개로 둘지」 묻고 멈춘다(action_required) → 그때만 --type config(실측)
venv() {
  local v; v="$(cat)"
  (cd "$1" && vercel env rm "$2" production --yes >/dev/null 2>&1
    printf '%s' "$v" | vercel env add "$2" production >/dev/null 2>&1 ||
      printf '%s' "$v" | vercel env add "$2" production --type config --yes >/dev/null 2>&1) ||
    { v=""; die "Vercel 환경 변수 $2 넣기 실패($1)"; }
  v=""
  printf '  ✔ %s — %s\n' "$(basename "$1")" "$2"
}
# Vercel 프로젝트 만들기(팀 VERCEL_SCOPE — 있으면 그대로) · 이 폴더에 연결(.vercel — gitignore · 뒤 env 명령은 연결된 팀을 쓴다)
link() {
  (cd "$1" && { vercel project add "$2" --scope "$VERCEL_SCOPE" >/dev/null 2>&1 || true; } && vercel link --yes --project "$2" --scope "$VERCEL_SCOPE" >/dev/null 2>&1) ||
    die "Vercel 프로젝트 $2 연결 실패 — deploy/demo/10-login.sh를 먼저 돌렸는지 본다"
  printf '  ✔ %s ← %s\n' "$2" "$1"
}

say "0/5 확인"
check_vercel
npx --yes "$WRANGLER" whoami >/dev/null 2>&1 || die "Cloudflare 로그인이 없다 — deploy/demo/10-login.sh를 먼저"

say "1/5 Vercel 프로젝트 셋"
link "$BACKEND" "$PREFIX-backend"
link "$WEB" "$PREFIX-web"
link "$ADMIN" "$PREFIX-admin"

say "2/5 Supabase DB — 마이그레이션"
clip "Supabase 대시보드 → 상단 Connect → Connection String → Method 「Session pooler」(포트 5432)의 주소를 복사한다. [YOUR-PASSWORD]를 프로젝트를 만들 때 정한 DB 비밀번호로 바꾼 뒤 복사" \
  "$(pooler_re 5432)" \
  "세션 풀러 주소가 아니다(지역 $POOLER_REGION · 포트 5432 · 사용자 postgres.<ref>)"
SESSION_URL="$CLIP"
REF="$(printf '%s' "$SESSION_URL" | sed -E 's#^postgres(ql)?://postgres\.([a-z0-9]+):.*#\2#')"
(cd "$BACKEND" && DATABASE_URL="$SESSION_URL" node db/migrate.ts) || die "마이그레이션 실패 — 위 오류 줄을 본다(비밀번호가 보이면 지우고 남긴다)"
unset SESSION_URL
echo "  ✔ 마이그레이션"

clip "같은 창에서 Method 「Transaction pooler」(포트 6543)의 주소를 복사한다([YOUR-PASSWORD]를 바꿔서)" \
  "$(pooler_re 6543)" \
  "트랜잭션 풀러 주소가 아니다(포트 6543)"
printf '%s' "$CLIP" | venv "$BACKEND" DATABASE_URL
unset CLIP

say "3/5 Supabase 사진 저장소"
clip "Supabase 대시보드 → Project Settings → API Keys → Secret keys의 키(sb_secret_…)를 복사한다" \
  '^sb_secret_[A-Za-z0-9_-]+$' "secret key 꼴이 아니다(sb_secret_…)"
SUPABASE_URL="https://$REF.supabase.co"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$SUPABASE_URL/storage/v1/bucket" \
  -H "apikey: $CLIP" -H 'content-type: application/json' \
  -d '{"id":"product-images","name":"product-images","public":true,"file_size_limit":2097152,"allowed_mime_types":["image/jpeg"]}')"
case "$code" in
  200 | 201) echo "  ✔ 버킷 product-images(공개 · 2MB · JPEG)" ;;
  409 | 400) echo "  ✔ 버킷 product-images — 이미 있음($code)" ;;
  *) echo "  ⚠ 버킷 만들기 응답 $code — 대시보드 Storage에서 product-images(Public · 2MB · image/jpeg)를 손으로 만든다" ;;
esac
printf '%s' "$CLIP" | venv "$BACKEND" SUPABASE_SECRET_KEY
unset CLIP

say "4/5 비밀 — 무작위 · 토스 · Sentry"
s_web="$(openssl rand -hex 32)"; s_admin="$(openssl rand -hex 32)"; s_job="$(openssl rand -hex 32)"
printf '%s' "$s_web" | venv "$BACKEND" INTERNAL_SECRET_WEB
printf '%s' "$s_web" | venv "$WEB" INTERNAL_SECRET
printf '%s' "$s_admin" | venv "$BACKEND" INTERNAL_SECRET_ADMIN
printf '%s' "$s_admin" | venv "$ADMIN" INTERNAL_SECRET
printf '%s' "$s_job" | venv "$BACKEND" JOB_SECRET
unset s_web s_admin
# 토스페이먼츠 개발자센터 → API 키 → 테스트 키(결제위젯 키면 test_gsk_ · test_gck_)
clip "토스페이먼츠 개발자센터 → API 키 → 테스트 「시크릿 키」(test_sk_… 또는 test_gsk_…)를 복사한다" \
  '^test_g?sk_[A-Za-z0-9_]+$' "토스 테스트 시크릿 키 꼴이 아니다(test_sk_… · test_gsk_… — 라이브 키는 넣지 않는다)"
printf '%s' "$CLIP" | venv "$BACKEND" TOSS_SECRET_KEY
clip "같은 화면의 테스트 「클라이언트 키」(test_ck_… 또는 test_gck_…)를 복사한다" \
  '^test_g?ck_[A-Za-z0-9_]+$' "토스 테스트 클라이언트 키 꼴이 아니다(test_ck_… · test_gck_…)"
printf '%s' "$CLIP" | venv "$WEB" NEXT_PUBLIC_TOSS_CLIENT_KEY
# Sentry → 각 프로젝트 → Settings → Client Keys (DSN)
DSN_RE='^https://[0-9a-f]+@[a-z0-9.]+\.sentry\.io/[0-9]+$'
clip "Sentry → 백엔드 프로젝트 → Settings → Client Keys의 DSN을 복사한다" "$DSN_RE" "Sentry DSN 꼴이 아니다(https://…@….sentry.io/숫자)"
printf '%s' "$CLIP" | venv "$BACKEND" SENTRY_DSN
clip "Sentry → 웹 프로젝트의 DSN을 복사한다" "$DSN_RE" "Sentry DSN 꼴이 아니다"
printf '%s' "$CLIP" | venv "$WEB" NEXT_PUBLIC_SENTRY_DSN
clip "Sentry → 어드민 프로젝트의 DSN을 복사한다" "$DSN_RE" "Sentry DSN 꼴이 아니다"
printf '%s' "$CLIP" | venv "$ADMIN" NEXT_PUBLIC_SENTRY_DSN
unset CLIP

say "5/5 Cloudflare Worker 비밀(JOB_SECRET — 백엔드와 같은 값)"
echo "  Worker가 아직 없다고 물으면 y(빈 Worker를 만들고 비밀만 넣음 — Cron은 첫 배포 때 올라감)"
printf '%s' "$s_job" | npx --yes "$WRANGLER" secret put JOB_SECRET --config "$WORKER_CONFIG" ||
  die "Worker 비밀 넣기 실패 — 위 줄을 본다(로그인 만료면 deploy/demo/30-worker.sh로 잇는다)"
unset s_job

# 비밀이 아닌 값만 남긴다(사진 공개 주소 · 이미지 출처에 그대로 나오는 값 — gitignore)
printf 'SUPABASE_REF=%s\nSUPABASE_URL=%s\n' "$REF" "$SUPABASE_URL" >"$PUBLIC_FILE"
end "✔ 비밀 넣기 끝 — 비밀이 아닌 값은 $PUBLIC_FILE · 다음: 비밀이 아닌 값 넣기 · 세 앱 배포 → deploy/demo/30-worker.sh"
