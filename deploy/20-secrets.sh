#!/usr/bin/env bash
# 비밀 — 이 스크립트가 만드는 것(무작위 · 실행마다)과 사람이 넣는 것(가입해서 받은 값)을 가른다. 값은 화면 · 로그에 찍지 않는다
# 사람이 넣는 것은 README 「사람 몫」 순서대로 — 클립보드에서 바로 stdin(pbpaste | gcloud secrets versions add … --data-file=-)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"

log "무작위 비밀(환경마다 — 표면별 공유 비밀 · 예약 작업 비밀)"
for e in $ENVS; do
  for k in internal-web internal-admin job; do secret_random "$(sec "$e" "$k")"; done
done

log "사람이 넣는 비밀 — 있는지만 본다(값은 보지 않는다)"
missing=""
for s in "$SEC_MAIL" "$SEC_TOSS_SECRET" "$SEC_TOSS_CLIENT" "$SEC_SENTRY_BACKEND" "$SEC_SENTRY_WEB" "$SEC_SENTRY_ADMIN"; do
  secret_create "$s"
  if secret_has_value "$s"; then ok "$s — 있음"; else missing="$missing $s"; printf '  ✖ %s — 값 없음\n' "$s"; fi
done
[ -z "$missing" ] || die "사람이 넣을 비밀이 비었다:$missing — deploy/README.md 「사람 몫」"
