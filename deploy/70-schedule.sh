#!/usr/bin/env bash
# 예약 작업 — 입금 기한(5분마다 · 백엔드 POST /jobs/expire — 끝에 메일 다시 보내기) · 매일 Job(04:00 KST — 덤프 → 사진 정리)
# 입금 기한: 작업 비밀을 머리글에(값은 Scheduler 설정에 남는다 — 프로젝트 보기 권한이면 읽힌다. 작업이 멱등이라 새도 해는 「한 번 더 돎」뿐 — B-NN) · 백엔드는 internal이어도 같은 프로젝트 Scheduler는 닿는다
#   (docs.cloud.google.com/run/docs/securing/ingress — 「Cloud Scheduler … using the default run.app URL」)
# 매일 Job: Cloud Run Admin API jobs.run을 실행 계정 $SA_SCHEDULER(그 Job의 run.invoker만)로
# 요금: $0.10/작업/31일 · 결제 계정마다 3개 무료(cloud.google.com/scheduler/pricing · 2026-10-29) — 이 구성 4개
# 사용: deploy/70-schedule.sh <stg|prod>
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
e="${1:?환경 stg 또는 prod}"
case "$e" in stg | prod) ;; *) die "환경은 stg · prod" ;; esac
PROJECT_NUMBER="$(project_number)"
export PROJECT_NUMBER
scheduler_sa="$SA_SCHEDULER@$PROJECT_ID.iam.gserviceaccount.com"

upsert() { # 이름 · 나머지 플래그 — 있으면 update, 없으면 create
  local name="$1"; shift
  if quiet gcloud scheduler jobs describe "$name" --location="$REGION"; then
    gcloud scheduler jobs update http "$name" --location="$REGION" "$@" --quiet >/dev/null
  else
    gcloud scheduler jobs create http "$name" --location="$REGION" "$@" --quiet >/dev/null
  fi
}

log "입금 기한 $(svc "$e" expire) — 5분마다 POST $(run_url "$e" backend)/jobs/expire"
# 머리글 값은 명령줄에 싣지 않는다 — gcloud 인자는 ~/.config/gcloud/logs와 ps에 남는다. Cloud Scheduler REST로: 본문은 표준 입력 · 토큰은 600 임시 파일(30-sql과 같은 방식)
job_url="https://cloudscheduler.googleapis.com/v1/projects/$PROJECT_ID/locations/$REGION/jobs"
job_name="projects/$PROJECT_ID/locations/$REGION/jobs/$(svc "$e" expire)"
hdr_file="$(mktemp)"
chmod 600 "$hdr_file"
printf 'Authorization: Bearer %s\nContent-Type: application/json\n' "$(gcloud auth print-access-token)" >"$hdr_file"
if quiet gcloud scheduler jobs describe "$(svc "$e" expire)" --location="$REGION"; then
  method=PATCH
  target="$job_url/$(svc "$e" expire)?updateMask=schedule,timeZone,httpTarget,attemptDeadline"
else
  method=POST
  target="$job_url"
fi
printf '{"name":"%s","schedule":"*/5 * * * *","timeZone":"Asia/Seoul","attemptDeadline":"120s","httpTarget":{"uri":"%s","httpMethod":"POST","headers":{"x-internal-secret":"%s"}}}' \
  "$job_name" "$(run_url "$e" backend)/jobs/expire" "$(secret_value "$(sec "$e" job)")" |
  curl -sS -f -o /dev/null -X "$method" -H "@$hdr_file" --data-binary @- "$target" ||
  { rm -f "$hdr_file"; die "입금 기한 작업 만들기 실패"; }
rm -f "$hdr_file"
ok "입금 기한"

log "매일 $(svc "$e" daily-run) — 04:00 KST · Job $(svc "$e" daily) 실행"
gcloud run jobs add-iam-policy-binding "$(svc "$e" daily)" --region="$REGION" \
  --member="serviceAccount:$scheduler_sa" --role=roles/run.invoker --quiet >/dev/null
upsert "$(svc "$e" daily-run)" --schedule="0 4 * * *" --time-zone=Asia/Seoul \
  --uri="https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$REGION/jobs/$(svc "$e" daily):run" \
  --http-method=post --oauth-service-account-email="$scheduler_sa" --attempt-deadline=60s
ok "매일"
