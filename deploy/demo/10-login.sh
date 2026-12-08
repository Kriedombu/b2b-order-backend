#!/bin/bash
# 데모 1단계 — Vercel · Cloudflare 명령줄 로그인. 가입은 브라우저에서 먼저 끝낸다(docs/데모-배포.md 11절)
# 로그인 정보는 각 도구가 이 기계에 저장한다 — 뒤 단계 실행기가 그대로 쓴다
# 쓰기: VERCEL_ACCOUNT=<계정> VERCEL_SCOPE=<팀 slug> bash deploy/demo/10-login.sh
# shellcheck source=deploy/demo/lib.sh
source "$(dirname "$0")/lib.sh"
need VERCEL_ACCOUNT "vercel whoami로 확인할 계정 이름"
need VERCEL_SCOPE "세 프로젝트를 둘 Vercel 팀 slug"

say "1/2 Vercel 로그인 — 계정 $VERCEL_ACCOUNT"
# 명령줄 로그인은 한 계정뿐 — 다른 계정이 들어 있으면 먼저 내보낸다
if [ "$(vercel whoami 2>/dev/null | tail -1)" != "$VERCEL_ACCOUNT" ]; then
  vercel logout >/dev/null 2>&1
  echo "  브라우저가 열리면 $VERCEL_ACCOUNT 계정으로 승인한다(다른 계정으로 로그인돼 있으면 브라우저에서 먼저 로그아웃)"
  vercel login || end "✖ Vercel 로그인이 끝나지 않았다. 이 실행기를 다시 돌린다" 1
fi
[ "$(vercel whoami 2>/dev/null | tail -1)" = "$VERCEL_ACCOUNT" ] ||
  end "✖ Vercel 계정이 $VERCEL_ACCOUNT 이 아니다($(vercel whoami 2>/dev/null | tail -1)) — 브라우저에서 로그아웃한 뒤 다시 돌린다" 1
vercel teams ls 2>&1 | grep -qw "$VERCEL_SCOPE" || end "✖ 팀 $VERCEL_SCOPE 이 보이지 않는다" 1
echo "  ✔ $VERCEL_ACCOUNT · 팀 $VERCEL_SCOPE"

say "2/2 Cloudflare 로그인 — 브라우저가 열리면 가입한 계정으로 Allow"
npx --yes "$WRANGLER" login || end "✖ Cloudflare 로그인이 끝나지 않았다. 이 실행기를 다시 돌린다" 1
npx --yes "$WRANGLER" whoami || end "✖ Cloudflare 로그인 확인 실패" 1

end "✔ 로그인 끝 — 다음: deploy/demo/20-put-secrets.sh"
