#!/usr/bin/env bash
# 시드(검수용 견본 데이터) — 50 다음 · 60 전. 시드 전에는 운영 설정(app_settings)이 없어 설정을 읽는 화면 · API가 500이다
# 🔴 업무 표를 모두 지운다 — 다시 돌리면 그 환경의 주문 · 가입이 사라진다. 그래서 DB 이름을 손으로 적어야 돈다(자동으로 다시 돌지 않게)
# 견본 거래처는 로그인 잠금 · 견본 관리자는 검토 모드에서만(공개 주소에서 test1234 금지) — 관리자는 뒤이어 scripts/ops.ts invite-owner
# 사용: deploy/55-seed.sh <stg|prod> <DB 이름 — b2b_stg · b2b_prod>
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
e="${1:?환경 stg 또는 prod}"
case "$e" in stg | prod) ;; *) die "환경은 stg · prod" ;; esac
[ "${2:-}" = "$(db_name "$e")" ] || die "둘째 인자에 DB 이름($(db_name "$e"))을 그대로 적는다 — 이 환경의 업무 표를 모두 지운다"
log "시드 $(db_name "$e") — Job $(svc "$e" ops)"
gcloud run jobs execute "$(svc "$e" ops)" --region="$REGION" --wait --quiet \
  --args=src/seed.ts --update-env-vars="SEED_CONFIRM=$(db_name "$e")" >/dev/null
ok "시드"
