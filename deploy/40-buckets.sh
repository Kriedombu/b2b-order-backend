#!/usr/bin/env bash
# 버킷 — 사진(환경마다 · 공개 읽기만 · 목록 안 됨) · 덤프(하나 · 공개 아님 · 6일 뒤 지움). 둘 다 서울 · 균일 접근 · 소프트 삭제 끔(우리 쪽 유예가 있다 · 지운 덤프가 보관 일수를 넘겨 남지 않게)
# 공개 읽기는 allUsers에 roles/storage.legacyObjectReader(objects.get 하나 — 목록 없음 · docs.cloud.google.com/storage/docs/access-control/making-data-public)
# 수명 규칙 삭제는 비동기라 늦을 수 있다(문서에 상한 없음) — 6일로 두어 사진 삭제 유예 8일과 이틀 틈(docs/운영-백업.md)
# 요금: 서울 Standard $0.023/GiB-월(무료 등급 없음 — cloud.google.com/storage/pricing · 2026-10-29)
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"

bucket_ensure() {
  quiet gcloud storage buckets describe "gs://$1" ||
    gcloud storage buckets create "gs://$1" --location="$REGION" --uniform-bucket-level-access \
      --soft-delete-duration=0 --quiet >/dev/null
  gcloud storage buckets update "gs://$1" --clear-soft-delete --quiet >/dev/null 2>&1 || true
}
lifecycle() {
  cat >"${TMPDIR:-/tmp}/b2b-lc-$1.json"
  gcloud storage buckets update "gs://$1" --lifecycle-file="${TMPDIR:-/tmp}/b2b-lc-$1.json" --quiet >/dev/null
}
bind() { gcloud storage buckets add-iam-policy-binding "gs://$1" --member="$2" --role="$3" --quiet >/dev/null; }

for e in $ENVS; do
  b="$(image_bucket "$e")"
  log "사진 버킷 $b"
  bucket_ensure "$b"
  # 끝나지 않은 분할 올리기는 하루 뒤 정리(docs/adr/0006-product-image-lifecycle.md — 객체 저장소 보정)
  lifecycle "$b" <<'JSON'
{"rule": [{"action": {"type": "AbortIncompleteMultipartUpload"}, "condition": {"age": 1}}]}
JSON
  bind "$b" allUsers roles/storage.legacyObjectReader
  # 백엔드는 자기 환경 사진만 올리고 지운다 · 매일 Job은 정리(지우기)
  bind "$b" "serviceAccount:$(sa "$e" backend)" roles/storage.objectUser
  bind "$b" "serviceAccount:$(sa "$e" job)" roles/storage.objectUser
  ok "$b — 공개 읽기(목록 없음) · 백엔드 · Job만 쓰기"
done

log "덤프 버킷 $DUMP_BUCKET(공개 아님 · ${DUMP_KEEP_DAYS}일 뒤 지움)"
bucket_ensure "$DUMP_BUCKET"
gcloud storage buckets update "gs://$DUMP_BUCKET" --public-access-prevention --quiet >/dev/null
lifecycle "$DUMP_BUCKET" <<JSON
{"rule": [{"action": {"type": "Delete"}, "condition": {"age": $DUMP_KEEP_DAYS}}]}
JSON
for e in $ENVS; do
  # 매일 Job: 덤프 만들기(덮어쓰기 없음 — ifGenerationMatch=0) · 복구 실연에서 받기 — 자기 환경 경로(<DB 이름>/)만. 스테이징 Job이 운영 덤프를 읽지 못하게(환경 분리)
  member="serviceAccount:$(sa "$e" job)"
  for role in roles/storage.objectCreator roles/storage.objectViewer; do
    # 조건 없이 준 옛 권한이 있으면 거둔다
    gcloud storage buckets remove-iam-policy-binding "gs://$DUMP_BUCKET" --member="$member" --role="$role" --condition=None --quiet >/dev/null 2>&1 || true
    gcloud storage buckets add-iam-policy-binding "gs://$DUMP_BUCKET" --member="$member" --role="$role" --quiet \
      --condition="^:^title=only-$e:expression=resource.name.startsWith(\"projects/_/buckets/$DUMP_BUCKET/objects/$(db_name "$e")/\")" >/dev/null
  done
done
ok "$DUMP_BUCKET — 공개 막음 · 수명 ${DUMP_KEEP_DAYS}일 · Job은 자기 환경 경로만"
