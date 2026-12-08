# ADR 0001 — 동시성은 DB가 지킨다

- 상태: Accepted
- 날짜: 2026-10-25

## 맥락

주문 제출 · 견적 전환 · 가입 · 사진 고치기처럼 「같은 대상에 하나만」 · 「한도를 넘지 않게」를 지켜야 하는 명령이 많다. 백엔드는 여러 인스턴스로 뜰 수 있고, 요청마다 연결 묶음에서 다른 연결 · 트랜잭션을 쓴다.

앱이 값을 읽어 검사한 뒤 쓰는 방식만으로는 동시에 온 두 요청이 같은 값을 읽고 둘 다 검사를 통과할 수 있다. PostgreSQL 기본 격리 수준(READ COMMITTED)은 이 경합을 막아 주지 않는다([PostgreSQL 문서 — Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html)).

## 결정

불변식은 DB가 지킨다. 앱의 검사는 알맞은 거절 코드를 고르기 위한 것이고, 마지막 방어는 DB다.

1. **제약 · 고유 색인 · 부분 고유 색인** — 「하나만」은 색인으로 막는다.
2. **행 잠금(`SELECT … FOR UPDATE`)** — 읽고-고치고-쓰는 명령은 대상 줄을 잠근 트랜잭션 안에서 다시 읽고 판정한다. 여러 줄을 잠글 때는 id 순으로 잠가 교착을 피한다.
3. **권고 잠금 · `SKIP LOCKED`** — 주기 작업은 여럿이 떠도 한 번에 하나만 돈다.

## 결과

좋은 점

- 인스턴스 수와 상관없이 불변식이 깨지지 않는다. 앱 검사를 거치지 않은 쓰기(운영 SQL · 새 코드의 빠뜨림)도 색인 · 제약이 막는다.
- 경합 결과가 결정적이다 — 진 쪽은 잠금이 풀린 뒤 바뀐 값을 보고 정해진 거절 코드로 답한다.

치르는 값

- 잠근 줄을 쓰는 명령은 줄을 서서 기다린다(같은 계정 · 같은 상품 · 같은 견적).
- 불변식이 바뀌면 마이그레이션으로 색인을 다시 만든다(예: `orders_one_per_quote`를 0001에서 만들고 0019에서 「취소된 주문은 세지 않음」으로 다시 만듦).
- 잠금 순서를 지키지 않으면 교착이 날 수 있어, 여러 줄 잠금은 `src/shop/data.ts`의 `loadProducts`(id 순)를 거친다.

지키는 장치

- 실제 PostgreSQL에 동시 요청을 보내는 시험: `test/orders.test.ts`(재고 3에 2 + 2 동시 주문 열 번 — 언제나 하나만 201 · 재고 음수 없음 / 같은 계정 · 다른 키 동시 제출 — 주문 하나), `test/images.test.ts`(동시 올리기 · 동시 고치기 · 동시 대표 바꾸기 — 성공은 언제나 하나 / 대표는 상품마다 하나를 색인이 막음), `test/jobs.test.ts`(작업 둘이 겹쳐도 한 번 · 작업과 입금 확인이 겹치면 하나만).

## 근거 코드

- `db/migrations/0001_shop.sql` — `products.stock_qty`의 `check (stock_qty >= 0)`(재고 음수 금지 — 마지막 방어) · `orders_one_per_quote`
- `db/migrations/0019_request_flow.sql` — `orders_one_per_quote`를 취소 주문 제외 부분 고유 색인으로 다시 만듦 · `order_claims_one_open`(주문마다 열린 취소 · 반품 요청 하나)
- `db/migrations/0002_account_support.sql` · `db/migrations/0016_account_flow.sql` — `accounts_bizno_one` · `accounts_email_one`(탈퇴하지 않은 계정끼리 사업자번호 · 이메일 하나)
- `db/migrations/0007_admin_invites.sql` — `admin_invites_one_live`(관리자마다 살아 있는 초대 하나)
- `db/migrations/0022_quote_requote.sql` — `quotes_one_requote`(견적마다 다시 요청 하나)
- `db/migrations/0023_admin_reauth_biz_cert.sql` — `accounts_one_biz_cert`(사업자등록증 파일 하나를 두 계정이 쓰지 않음)
- `db/migrations/0008_product_images.sql` · `db/migrations/0009_image_cover.sql` — `product_images_slot`(상품 · 자리 고유 · 커밋 때 검사) · 자리 1-5 check · `product_images_one_cover`(상품마다 대표 하나)
- `src/shop/data.ts` — `loadAccount` · `loadProducts` · `loadOrders`의 `lock` 선택(`for update` · 상품은 id 순)
- `src/shop/orders.ts` — 주문 제출: 계정 줄 잠금 · 상품 줄 잠금(id 순) · 견적 줄 `for update` + `orders_one_per_quote`
- `src/shop/jobs.ts` — 입금 기한 작업: `pg_try_advisory_xact_lock`(못 잡으면 이번 차례 건너뜀) 뒤 주문 줄 잠금
- `src/shop/mail.ts` — 보낼 메일 가져오기: `for update skip locked`
- `src/images.ts` — 사진 명령: 상품 줄 `for update` · 정리 작업 권고 잠금
