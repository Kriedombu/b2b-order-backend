# ADR 0002 — Idempotency-Key 재전송 기록을 명령과 한 트랜잭션에

- 상태: Accepted
- 날짜: 2026-10-25

## 맥락

계약은 명령(POST)마다 `Idempotency-Key`를 받는다 — 같은 키로 다시 보내면 처음 결과를 그대로 돌려주고(두 번 눌러도 한 번), 같은 키를 다른 본문에 쓰면 422다(`contract/openapi.yaml` 머리 설명).

재전송 기록을 명령과 따로 쓰면 틈이 생긴다. 명령은 커밋됐는데 기록이 빠지면 재전송이 명령을 두 번 돌리고, 기록은 남았는데 명령이 되돌려지면 없는 결과를 돌려준다. 같은 키가 동시에 오면 둘 다 「처음」으로 보일 수도 있다.

## 결정

`remembered()`(`src/idempotency.ts`)가 명령과 키 기록을 **한 트랜잭션**에서 다룬다.

1. 키가 없으면 명령만 트랜잭션으로 돌린다.
2. 키가 있으면 먼저 `idempotency_keys`에 `insert … on conflict do nothing`으로 키 줄을 넣는다. 기본 키는 `(scope, key)`.
3. 넣었으면 같은 트랜잭션에서 명령을 돌리고, 응답(상태 · 본문)을 그 줄에 적는다.
4. 넣지 못했으면(이미 있음) 지문을 비교한다 — 같으면 저장한 응답을 그대로, 다르면 422 `IDEMPOTENCY_KEY_REUSED`.

세부:

- 같은 키가 동시에 오면 둘째의 insert는 고유 키 때문에 첫째 트랜잭션이 끝날 때까지 기다렸다가 충돌하고, 첫째가 남긴 결과를 읽는다 — 명령은 한 번만 돈다.
- 첫째가 실패해 되돌려지면 키 줄도 사라져 같은 키로 다시 보낼 수 있다.
- 응답 본문은 `jsonb`가 아니라 `text`로 둔다 — `jsonb`는 키 순서를 바꿔 「처음 결과 그대로」가 글자 단위로 깨진다.
- 지문은 받은 본문을 JSON으로 읽은 값의 `JSON.stringify`다.
- 범위(scope)는 명령 종류에 따라 계정 · 세션 토큰 · 전역으로 나눈다(예: 주문 제출은 `order:<계정 id>`).
- 기억하면 안 되는 답(주문 취소 때 결제 대행사 무응답 502 등 — 같은 키로 다시 보내면 다시 조회해야 하는 것)은 `Unremembered`를 던져 트랜잭션 · 키 줄째 되돌리고, 부르는 쪽이 바깥에서 잡아 답한다.

## 결과

좋은 점

- 명령 결과와 재전송 기록이 함께 커밋되거나 함께 사라진다 — 둘이 어긋나는 상태가 없다.
- 같은 키 동시 요청의 직렬화를 DB 기본 키가 맡는다([ADR 0001](0001-concurrency-guarded-by-database.md)과 같은 원리). 앱 쪽 잠금 · 캐시가 없다.

치르는 값

- 같은 키의 둘째 요청은 첫째가 끝날 때까지 기다린다.
- 키 줄이 쌓인다(`created_at`이 있으나 이 결정은 지우는 주기를 정하지 않는다).
- 「기억하지 않는 답」은 명령마다 `Unremembered`로 골라 적어야 한다.

지키는 장치

- `test/orders.test.ts` — 같은 키 · 같은 본문이면 처음 응답과 글자까지 같음(그 뒤 주문을 취소해도) · 같은 키 · 다른 본문이면 422 · 같은 키로 동시에 두 번 보내면 주문 하나 · 두 응답 글자까지 같음 · 본문 검사 실패(400)도 기록에 남음.

## 근거 코드

- `src/idempotency.ts` — `remembered()` · `Unremembered`
- `db/migrations/0001_shop.sql` — `idempotency_keys` 표(`primary key (scope, key)` · `body text`)
- `src/shop/orders.ts` — 주문 제출이 `remembered()`로 감쌈(범위 `order:<계정 id>`) · 바로 취소(`cancelOrder`)는 결제 대행사 무응답 502 `PG_UNAVAILABLE`을 `Unremembered`로 던져 기록 밖에서 답함
- `contract/openapi.yaml` — 머리 설명의 `Idempotency-Key` 규칙
