# ADR 0006 — 상품 이미지의 수명: 불변 키 · 전체 순서 · 삭제 큐 · 유예 뒤 정리

- 상태: Accepted
- 날짜: 2026-10-27

## 맥락

운영자는 어드민에서 상품마다 사진을 올리고, 바꾸고, 순서와 대표를 정하고, 뺀다(상품당 최대 5장). 파일은 객체 저장소에, 참조는 DB에 있어 둘이 한 트랜잭션으로 묶이지 않는다. 지켜야 할 것은 셋이다.

- 화면에 깨진 사진이 나오지 않는다(참조는 있는데 파일이 없는 상태가 없다).
- 쓰지 않는 파일은 결국 지워진다(파일은 있는데 어디서도 참조하지 않는 상태가 남지 않는다).
- 두 운영자가 동시에 고쳐도 순서 · 대표가 섞이지 않는다.

설계 과정과 버린 안은 [`docs/이미지-설계안.md`](../이미지-설계안.md)에 있다.

## 결정

1. **키는 서버가 정하고 바꾸지 않는다.** 키는 `i_` + 무작위 16바이트의 base32 26자. 같은 키에 덮어쓰지 않는다 — 교체는 새 키로 올리고 그 자리의 옛 키를 뺀다. 키 하나에 크기 둘(`p/<키>/small.jpg` · `p/<키>/large.jpg`)이고, 불변이라 캐시는 `public, max-age=31536000, immutable`.
2. **순서는 최종 키 목록 전체를 한 트랜잭션에서 다시 쓴다.** 고치기 요청은 화면이 불러온 목록 · 대표(`base` · `baseCover`)와 최종 목록 · 대표(`keys` · `cover`)를 보낸다. 상품 줄을 잠그고 지금 목록이 `base` · `baseCover`와 다르면 409 `IMAGES_CHANGED`. `keys`는 `base` 안의 키만(새 키는 올리기로만 들어온다) · 겹침 없음. 자리는 `unnest … with ordinality` 한 문장으로 다시 쓰고, 같은 자리 고유 제약은 커밋 때 검사한다(`deferrable initially deferred`). 상품 표에 판 번호 칸을 더하지 않고 `base` 비교로 동시 수정을 막는다 — 키가 불변이고 뺀 키는 다시 붙지 않으므로 효과가 같다.
3. **참조를 지우는 트랜잭션 안에서 삭제 큐에 넣는다.** 빼거나 바꾼 키는 `product_images`에서 지우는 같은 트랜잭션에서 `image_delete_queue`에 (키, `due_at` = 지금 + 8일, `detached`)로 들어간다.
4. **올리기는 선행 큐 줄로 한다.** ① 새 키를 큐에 (`due_at` = 지금 + 8일, `upload`)로 먼저 커밋 ② 저장소에 파일 쓰기 ③ 상품 줄을 잠그고 다시 검사한 뒤 그 큐 줄을 지우고(정확히 1줄이어야 함) 사진 줄을 넣는다. 어느 단계에서 멈춰도 키는 큐에 남아 지워진다 — 「올렸지만 저장하지 않은」 대기 상태 · 대기 표가 없다. 저장소 쓰기가 실패하면 큐 줄을 「지금 지움」(`failed`)으로 돌리고 503.
5. **정리 작업이 유예 뒤 파일을 지운다.** 권고 잠금(`pg_try_advisory_xact_lock(72102)` — 못 잡으면 건너뜀) → `due_at`이 지난 줄을 `limit 200 for update skip locked`로 가져옴 → 키마다 저장소에서 삭제(없는 파일은 성공) → 성공한 줄만 큐에서 지움. 실패한 줄은 남아 다음 차례에 다시 시도한다.
6. **버킷 목록은 훑지 않는다.** 무엇을 지울지는 DB(큐)가 정한다. 공개 읽기 권한도 목록 권한이 없는 역할(`roles/storage.legacyObjectReader`)로 준다.
7. **유예는 8일** — DB 백업 · 시점 복구(PITR) 보관 7일보다 길게 둔다. DB를 며칠 전으로 되돌려 되살아난 참조가 이미 지운 파일을 가리키지 않게 하기 위해서다.
8. **저장소 호출(쓰기 · 지우기 · 공개 주소)은 모듈 하나로 감춘다.** 어댑터는 넷 — 로컬 파일(fs) · GCS · Supabase Storage · 메모리(시험).

대표 사진은 순서와 따로 둔다(계약 1.5.0). 상품마다 대표 하나는 부분 고유 색인이 지키고, 「사진이 있으면 대표가 있다」는 상품 줄을 잠근 트랜잭션이 지킨다.

## 결과

좋은 점

- 참조가 살아 있는 동안 파일은 지워지지 않는다 — 큐에 들어가는 키는 이미 참조가 없는 키뿐이다.
- 올리기 · 붙이기 · 저장소 장애 어느 지점에서 실패해도 남는 파일은 큐가 데려간다.
- 키가 불변이라 CDN · 브라우저 캐시를 1년 불변으로 둘 수 있다.
- 저장소를 바꿔도 `src/storage.ts`만 바뀐다(GCS 배포와 Supabase 데모가 같은 코드).
- 주문 · 견적 줄에는 이미지 키를 남기지 않는다 — 사진을 지워도 주문 기록이 깨지지 않는다.

치르는 값

- 지운 사진 파일은 최대 8일(+ 정리 주기) 동안 저장소에 남아 저장 비용이 든다.
- 교체는 새 파일 쓰기다 — 같은 주소의 내용을 바꾸지 않는다.
- 동시 고치기에서 진 쪽은 409를 받고 목록을 다시 불러와야 한다.
- 정리 작업이 돌아야 한다. 실행 방법은 배포처마다 다르다 — 서버 안 5분 주기(`IMAGE_SWEEP=1`) · 예약 작업이 부르는 `POST /jobs/sweep`(`IMAGE_SWEEP=0`일 때) · GCP 매일 덤프 Job 끝의 `scripts/image-sweep.ts`.

지키는 장치

- DB 제약: 키 꼴 check · 자리 1-5 check · `product_images_slot`(상품 · 자리 고유 · 커밋 때 검사) · `product_images_one_cover`(상품마다 대표 하나)
- `test/images.test.ts` — 새 키 꼴 · 겹치지 않음 / 저장소 지우기(없는 키는 성공 · GCS 404는 성공 · 500은 던짐) / 올리기 · 5장 상한 · 바꾸기(옛 키는 유예 8일 큐) · 저장소 쓰기 실패 / 동시 올리기 · 동시 고치기 · 동시 대표 바꾸기 — 성공은 언제나 하나 / 대표 하나를 색인이 막음 / 정리 작업: 기한 지난 줄만 · 삭제 실패면 줄이 남음 · 둘이 함께 돌아도 한 번
- `test/admin-images.test.ts` — HTTP 응답 · 거절 코드 · 감사 기록이 사진과 한 트랜잭션(감사 쓰기 실패면 사진도 그대로) · 시계를 8일 옮기면 뺀 사진 파일 · 큐 줄이 지워지고 7일이면 그대로

## 근거 코드

- `db/migrations/0008_product_images.sql` — `product_images`(키 check · 자리 1-5 · `product_images_slot` deferrable) · `image_delete_queue`(`due_at` 색인 · `reason` = `upload` · `detached` · `failed`)
- `db/migrations/0009_image_cover.sql` — `cover` 칸 · `product_images_one_cover` 부분 고유 색인
- `src/images.ts` — `uploadImage`(선행 큐 줄) · `arrangeImages`(전체 순서 · base 비교) · `sweepImages` · `sweepOnce` · `startImageSweep` · `DELETE_GRACE_MS`(8일) · `SWEEP_LIMIT`(200) · `IMAGE_MAX`(5)
- `src/storage.ts` — `newImageKey` · `IMAGE_KEY_RE` · `objectName` · `CACHE_CONTROL` · 어댑터 `fsStore` · `gcsStore` · `supabaseStore` · `memoryStore`
- `src/admin/images.ts` — 어드민 연산 `adminUploadProductImage`(`POST /admin/products/{id}/images`) · `adminArrangeProductImages`(`PATCH` 같은 경로): 본문 · 형식 · 용량 검사 · 감사 기록
- `src/server.ts` · `src/app.ts` — 5분 주기 실행 · `POST /jobs/sweep`
- `scripts/image-sweep.ts` — 한 번 실행(다 지울 때까지 · 상한 20번)
- `deploy/50-backend.sh` — 매일 Job이 `db-backup.ts` 성공 뒤 `image-sweep.ts`
- `deploy/40-buckets.sh` — 공개 읽기 `roles/storage.legacyObjectReader`(목록 없음)
- [`docs/이미지-설계안.md`](../이미지-설계안.md) — 설계 · 반박 · 바꾼 기본값
