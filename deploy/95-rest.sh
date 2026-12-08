#!/usr/bin/env bash
# 쉬기 · 다시 켜기 — DB만 멈추면 /health · /jobs/expire가 500이 되어 오류 추적 무료 한도를 먹고 알림이 울린다. 그래서 순서대로
# 쉬기: 예약 작업 일시정지 → 가동 검사 지우기(끄는 설정이 없다 — gcloud monitoring uptime update에 플래그 없음) → DB 멈춤. 남는 비용은 디스크 · 백업 · DNS · 비밀
# 켜기: DB 켬 → 가동 검사 다시(80 — 알림 정책의 check_id도 맞춘다) → 예약 작업 재개
# 사용: deploy/95-rest.sh off | on
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
mode="${1:?off 또는 on}"
jobs_of() { gcloud scheduler jobs list --location="$REGION" --format='value(name)' --filter='name~/b2b-' 2>/dev/null | sed 's#.*/##'; }
case "$mode" in
  off)
    for j in $(jobs_of); do
      if [ "$(gcloud scheduler jobs describe "$j" --location="$REGION" --format='value(state)')" = PAUSED ]; then ok "예약 작업 이미 멈춤 $j"; continue; fi
      gcloud scheduler jobs pause "$j" --location="$REGION" --quiet >/dev/null; ok "예약 작업 멈춤 $j"
    done
    # 알림 정책이 가동 검사를 물고 있으면 검사를 지울 수 없다(INVALID_ARGUMENT — 2026-11-08 실측). 정책부터 — 켜기(80)가 정책 · 채널을 다시 만든다
    for p in $(gcloud monitoring policies list --filter='displayName:"b2b"' --format='value(name)' 2>/dev/null); do
      gcloud monitoring policies delete "$p" --quiet >/dev/null
      ok "알림 정책 지움 ${p##*/}"
    done
    for id in $(gcloud monitoring uptime list-configs --filter='displayName:"b2b"' --format='value(name)' 2>/dev/null); do
      gcloud monitoring uptime delete "${id##*/}" --quiet >/dev/null
      ok "가동 검사 지움 ${id##*/}"
    done
    gcloud sql instances patch "$SQL_INSTANCE" --activation-policy=NEVER --quiet >/dev/null
    ok "DB $(gcloud sql instances describe "$SQL_INSTANCE" --format='value(state)')"
    ;;
  on)
    # 켜기는 10분을 넘길 수 있다(2026-11-08 실측 — patch가 「taking longer than expected」로 실패하고 뒤 단계가 돌지 않았다).
    # 그래서 기다리지 않고 요청만 보낸 뒤 RUNNABLE을 8분까지 본다. 그 안에 안 되면 멈추고, 다시 실행하면 이어서 한다
    if [ "$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(settings.activationPolicy)')" != ALWAYS ]; then
      gcloud sql instances patch "$SQL_INSTANCE" --activation-policy=ALWAYS --async --quiet >/dev/null
    fi
    for _ in $(seq 1 48); do
      [ "$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(state)')" = RUNNABLE ] && break
      sleep 10
    done
    state="$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(state)')"
    [ "$state" = RUNNABLE ] || die "DB 아직 $state — 잠시 뒤 deploy/95-rest.sh on을 다시 실행한다(이어서 한다)"
    ok "DB $state"
    for e in $ENVS; do
      if quiet gcloud run services describe "$(svc "$e" web)" --region="$REGION"; then bash "$DEPLOY_DIR/80-monitor.sh" "$e"; fi
    done
    for j in $(jobs_of); do gcloud scheduler jobs resume "$j" --location="$REGION" --quiet >/dev/null; ok "예약 작업 재개 $j"; done
    ;;
  *) die "off · on" ;;
esac
