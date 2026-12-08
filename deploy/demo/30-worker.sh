#!/bin/bash
# 데모 3단계 — Cloudflare 로그인 → 정각 되돌림 Worker 올리기 → 작업 비밀(JOB_SECRET)을 백엔드 Vercel · Worker에 같은 새 무작위 값으로
# 20-put-secrets.sh 5단계가 Cloudflare 로그인 만료(「Not logged in … non-interactive」)로 멈춘 뒤를 잇는 데도 쓴다
# 무작위 값은 이 실행기 안에서 만들어 두 곳에 바로 넣고 지운다. 다시 돌려도 된다(값이 새로 바뀌어 두 곳이 함께 바뀜)
# 쓰기: bash deploy/demo/30-worker.sh   (백엔드 레포가 Vercel 프로젝트에 연결돼 있어야 한다 — 20-put-secrets.sh 1단계)
# shellcheck source=deploy/demo/lib.sh
source "$(dirname "$0")/lib.sh"

say "1/3 Cloudflare 로그인"
if ! cf_logged_in; then
  echo "  브라우저가 열리면 Worker를 둘 Cloudflare 계정으로 Allow 한다"
  npx --yes "$WRANGLER" login || end "✖ Cloudflare 로그인이 끝나지 않았다. 이 실행기를 다시 돌린다" 1
  cf_logged_in || end "✖ Cloudflare 로그인 확인 실패 — 이 실행기를 다시 돌린다" 1
fi
echo "  ✔ Cloudflare 로그인"

say "2/3 Worker 올리기 — 매시 정각에 백엔드 /jobs/demo-reset(주소는 worker/wrangler.toml [vars])"
(cd "$DEMO_DIR/worker" && npx --yes "$WRANGLER" deploy --config "$WORKER_CONFIG") ||
  end "✖ Worker 올리기 실패 — 위 몇 줄을 본다" 1

say "3/3 작업 비밀 — 백엔드 Vercel과 Worker에 같은 새 값"
s="$(openssl rand -hex 32)"
(cd "$BACKEND" && vercel env rm JOB_SECRET production --yes >/dev/null 2>&1; printf '%s' "$s" | vercel env add JOB_SECRET production >/dev/null 2>&1) ||
  { unset s; end "✖ Vercel JOB_SECRET 넣기 실패 — 위 줄을 본다" 1; }
echo "  ✔ Vercel $PREFIX-backend — JOB_SECRET"
printf '%s' "$s" | npx --yes "$WRANGLER" secret put JOB_SECRET --config "$WORKER_CONFIG" ||
  { unset s; end "✖ Worker 비밀 넣기 실패 — 위 줄을 본다" 1; }
unset s
end "✔ 워커 끝"
