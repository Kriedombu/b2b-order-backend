#!/usr/bin/env bash
# 이미지만 빌드 · 올리기 — DB를 켜기 전에(빌드에서 막혀도 DB 요금이 나가지 않게). 이미 있으면 건너뛴다 · 50 · 60은 같은 태그를 그대로 쓴다
# 사용: deploy/45-images.sh backend | deploy/45-images.sh <stg|prod> <web|admin> — 한 번에 하나(한 명령 10분 안 · 끊겨도 다시 돌리면 빌드 캐시로 이어진다)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
if [ "${1:-}" = backend ]; then
  ensure_backend_image
  exit 0
fi
e="${1:?backend 또는 환경 stg · prod}"
part="${2:?web 또는 admin}"
case "$e" in stg | prod) ;; *) die "환경은 stg · prod" ;; esac
case "$part" in web | admin) ;; *) die "web · admin" ;; esac
PROJECT_NUMBER="$(project_number)"
export PROJECT_NUMBER
ensure_front_image "$e" "$part"
