#!/usr/bin/env bash
# 가동 검사 + 알림 — 5분마다 세 서비스(백엔드 /health · 웹 · 어드민 로그인 쪽). 장애 감지와 「쉬면 0대 → 첫 방문 느림」 막기를 겸한다
# internal 백엔드에도 닿는다(docs.cloud.google.com/run/docs/securing/ingress — 「Synthetic monitors (including uptime checks)」)
# 알림은 메일(ALERT_EMAIL) — 받는 데까지 확인은 일부러 실패하는 임시 검사로(docs/operations/배포.md · 그 뒤 지운다)
# 요금: 가동 검사 프로젝트마다 월 100만 회 무료 · 알림 정책은 2027-09 전까지 무료(cloud.google.com/stackdriver/pricing · 2026-10-29)
# 사용: deploy/80-monitor.sh <stg|prod> [--alert-test | --alert-test-off]
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
e="${1:?환경 stg 또는 prod}"
case "$e" in stg | prod) ;; *) die "환경은 stg · prod" ;; esac
: "${ALERT_EMAIL:?deploy/local.env에 ALERT_EMAIL}"
PROJECT_NUMBER="$(project_number)"
export PROJECT_NUMBER

# 체커는 최소 3개(docs.cloud.google.com/monitoring/uptime-checks — 미국 지역만 3개 · 나머지 1개) — 전체 지역이면 6개라 요청 · 송신이 두 배
UPTIME_REGIONS=asia-pacific,usa-oregon,usa-virginia

log "알림 채널(메일)"
# 서버 쪽 필터는 라벨 값 비교를 거절할 때가 있어(INVALID_ARGUMENT — 2026-11-06 실측) 목록을 받아 여기서 고른다
channel="$(gcloud beta monitoring channels list --format='value(name,labels.email_address)' | awk -v a="$ALERT_EMAIL" '$2 == a { print $1; exit }')"
if [ -z "$channel" ]; then
  channel="$(gcloud beta monitoring channels create --display-name="b2b 알림" --type=email \
    --channel-labels="email_address=$ALERT_EMAIL" --format='value(name)' --quiet)"
fi
ok "채널"

check() { # 표시 이름 · 서비스 · 경로
  local name="$1" part="$2" path="$3" host
  host="$(run_url "$e" "$part" | sed 's#https://##')"
  local id
  id="$(gcloud monitoring uptime list-configs --filter="displayName=\"$name\"" --format='value(name)' --limit=1)"
  if [ -z "$id" ]; then
    gcloud monitoring uptime create "$name" --resource-type=uptime-url \
      --resource-labels="host=$host,project_id=$PROJECT_ID" --protocol=https --path="$path" \
      --period=5 --timeout=10 --status-classes=2xx --regions="$UPTIME_REGIONS" --quiet >/dev/null
    id="$(gcloud monitoring uptime list-configs --filter="displayName=\"$name\"" --format='value(name)' --limit=1)"
  fi
  local check_id="${id##*/}"
  # 검사를 지웠다가 다시 만들면 check_id가 바뀐다 — 옛 id를 가리키는 정책은 조용히 알림이 끊기므로 지우고 새로 만든다
  local policy filter channels
  policy="$(gcloud monitoring policies list --filter="displayName=\"$name 실패\"" --format='value(name)' --limit=1)"
  if [ -n "$policy" ]; then
    filter="$(gcloud monitoring policies describe "$policy" --format='value(conditions[0].conditionThreshold.filter)')"
    channels="$(gcloud monitoring policies describe "$policy" --format='value(notificationChannels)')"
    # ALERT_EMAIL을 바꾸면 채널이 달라진다 — 옛 채널을 가리키는 정책은 옛 주소로 계속 보내므로 함께 새로 만든다
    case "$filter|$channels" in
      *"$check_id"*"|$channel") ;;
      *)
        gcloud monitoring policies delete "$policy" --quiet >/dev/null
        policy=""
        ;;
    esac
  fi
  if [ -z "$policy" ]; then
    cat >"${TMPDIR:-/tmp}/b2b-policy.json" <<JSON
{
  "displayName": "$name 실패",
  "combiner": "OR",
  "conditions": [{
    "displayName": "$name 가동 검사 실패",
    "conditionThreshold": {
      "filter": "metric.type=\\"monitoring.googleapis.com/uptime_check/check_passed\\" AND metric.label.check_id=\\"$check_id\\" AND resource.type=\\"uptime_url\\"",
      "aggregations": [{"alignmentPeriod": "1200s", "perSeriesAligner": "ALIGN_NEXT_OLDER", "crossSeriesReducer": "REDUCE_COUNT_FALSE", "groupByFields": ["resource.label.*"]}],
      "comparison": "COMPARISON_GT", "thresholdValue": 1, "duration": "60s",
      "trigger": {"count": 1}
    }
  }],
  "notificationChannels": ["$channel"]
}
JSON
    gcloud monitoring policies create --policy-from-file="${TMPDIR:-/tmp}/b2b-policy.json" --quiet >/dev/null
  fi
  ok "$name — $path"
}

# 알림이 메일까지 오는지 확인(검수 8-2) — 일부러 실패하는 임시 검사. 받았으면 지운다(지우기는 95-rest · 99-teardown도 이름으로 잡는다)
if [ "${2:-}" = --alert-test ]; then
  check "b2b $e 임시 실패" web /no-such-page-alert-test
  exit 0
fi
if [ "${2:-}" = --alert-test-off ]; then
  for p in $(gcloud monitoring policies list --filter="displayName=\"b2b $e 임시 실패 실패\"" --format='value(name)'); do gcloud monitoring policies delete "$p" --quiet >/dev/null; done
  for u in $(gcloud monitoring uptime list-configs --filter="displayName=\"b2b $e 임시 실패\"" --format='value(name)'); do gcloud monitoring uptime delete "${u##*/}" --quiet >/dev/null; done
  ok "임시 검사 지움"
  exit 0
fi

check "b2b $e backend" backend /health
# 웹은 첫 화면이 아니라 작은 JSON — 송신이 적고(한국 밖 체커라도 바이트 값은 든다) 웹 · 백엔드 · DB를 함께 본다
check "b2b $e web" web /api/settings
check "b2b $e admin" admin /login
