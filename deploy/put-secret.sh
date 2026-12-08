#!/usr/bin/env bash
# 사람 몫 비밀 넣기 — 값이 화면 · 대화에 나오지 않게 클립보드에서 바로 Secret Manager로
#   deploy/put-secret.sh <비밀 이름>            클립보드(pbpaste)의 값을 새 판으로 넣는다 — 넣은 뒤 클립보드를 비운다
#   deploy/put-secret.sh --random <비밀 이름>   무작위 64자를 만들어 넣고, 같은 값을 클립보드에 둔다(Apps Script 스크립트 속성에 붙여 넣을 때 — 붙인 뒤 클립보드를 비운다)
# 이름은 deploy/env.sh의 SEC_* (b2b-mail-secret · b2b-toss-secret-key · b2b-toss-client-key · b2b-sentry-dsn-backend · b2b-sentry-dsn-web · b2b-sentry-dsn-admin)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"

random=0
if [ "${1:-}" = --random ]; then random=1; shift; fi
name="${1:?비밀 이름}"
case " $SEC_MAIL $SEC_TOSS_SECRET $SEC_TOSS_CLIENT $SEC_SENTRY_BACKEND $SEC_SENTRY_WEB $SEC_SENTRY_ADMIN " in
  *" $name "*) ;;
  *) die "사람이 넣는 비밀 이름이 아니다: $name" ;;
esac
quiet gcloud services list --enabled --filter=name:secretmanager.googleapis.com --format='value(name)' |
  grep -q secretmanager || gcloud services enable secretmanager.googleapis.com --quiet
secret_create "$name"
if [ "$random" = 1 ]; then
  value="$(openssl rand -hex 32)"
  printf '%s' "$value" | gcloud secrets versions add "$name" --data-file=- --quiet >/dev/null
  printf '%s' "$value" | pbcopy
  unset value
  ok "$name — 무작위 값을 넣었고 클립보드에 같은 값이 있다(붙여 넣은 뒤 아무 글이나 복사해 클립보드를 덮는다)"
else
  [ -n "$(pbpaste)" ] || die "클립보드가 비었다 — 값을 복사한 뒤 다시"
  pbpaste | tr -d '\r\n' | gcloud secrets versions add "$name" --data-file=- --quiet >/dev/null
  printf '' | pbcopy
  ok "$name — 클립보드의 값을 넣었다(클립보드 비움)"
fi
