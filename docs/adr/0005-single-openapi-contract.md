# ADR 0005 — 계약 원본은 하나(OpenAPI) · 프론트는 바이트 사본

- 상태: Accepted
- 날짜: 2026-10-25

## 맥락

이 백엔드를 두 프론트 레포가 부른다 — 거래처가 쓰는 사용자 웹(`b2b-order-web`)과 운영자가 쓰는 어드민(`b2b-order-admin`). 세 레포가 경로 · 필드 · 거절 코드를 각자 적으면 조용히 어긋난다. 특히 거절 코드는 사유가 여럿일 때 어느 것을 먼저 돌려줄지까지 맞아야 화면 문구가 맞는다.

## 결정

1. **계약 원본은 이 레포의 `contract/openapi.yaml` 하나다**(OpenAPI 3.1.0). 판은 `info.version`(지금 1.14.0)으로 올린다.
2. **두 프론트는 바이트까지 같은 사본을 쓴다.** 사본을 손으로 고치지 않는다. 각 프론트의 게이트가 사본과 원본(형제 레포 · 환경 변수 `BACKEND_ORIGIN`)의 바이트를 비교한다.
3. **변경은 초안 → 원본 순서다.** 화면이 새 연산을 먼저 요구하면 프론트가 자기 사본에 초안을 쓰고 계약 밖 표시 파일 `contract/draft.json`(`version` · `base.version` · `base.sha256`)을 둔다. 표시가 있는 동안에는 사본이 원본과 달라도 되지만, 원본이 표시의 출발점(sha256) 그대로이고 사본 판이 표시 판일 때만이다. 이 레포가 초안을 바이트 그대로 받으면 표시를 지운다. 초안과 다르게 바꿔야 하면 원본을 고치지 않고 초안을 낸 쪽으로 되돌린다.
4. **거절 enum은 순서가 우선순위다.** 계약의 거절 enum 설명에 「순서가 우선순위」로 적고, 서버는 걸린 사유가 여럿이면 enum 순서에서 첫째 하나를 돌려준다.
5. **서버의 값 목록은 계약과 순서까지 같다.** `src/contract-types.ts`가 계약 enum을 `as const` 배열로 옮겨 두고, 시험이 계약 원본을 읽어 하나씩 맞춘다.

같은 원리를 반대 방향에도 쓴다. 사용자 웹이 원본인 것 셋 — 목 데이터(= 이 레포의 시드) · 견본 사진 · 거절 문구 — 은 이 레포가 사본으로 받고 `pnpm check:copies`가 비교한다.

| 사본(이 레포)       | 원본(사용자 웹)               | 같아야 하는 정도                               |
| ------------------- | ----------------------------- | ---------------------------------------------- |
| `db/seed/data.json` | `lib/mock/fixtures/data.json` | 바이트                                         |
| `db/seed/images/`   | `public/mock-images/`         | 파일 목록 · 바이트                             |
| `src/messages.ts`   | `lib/api/messages.ts`         | 머리 세 줄 뒤, import 경로 하나만 바꾼 채 같음 |

## 결과

좋은 점

- 세 레포가 같은 파일을 본다 — 어긋남은 게이트가 첫 다른 줄과 함께 알린다.
- 프론트는 백엔드 구현을 기다리지 않고 초안 사본으로 목(mock) 개발을 먼저 할 수 있다.
- 거절 우선순위가 계약에 있어 목 · 서버 · 화면 문구가 같은 사유를 고른다.

치르는 값

- 계약 변경마다 세 레포를 오간다(초안 → 원본 → 사본 다시 받기 · 표시 지우기).
- 사본 검사는 원본 레포가 옆에 있어야 돈다. 원본이 없는 기계(CI 등)에서는 건너뛰고 건너뛰었다고 쓴다.
- 거절 enum의 순서를 바꾸면 계약 변경이다.

지키는 장치

- `test/contract-types.test.ts` — `CONTRACT_ENUMS`의 모든 값 목록이 계약 원본 enum과 순서까지 같은지(`pnpm test`)
- `scripts/check-copies.ts` — 시드 · 견본 사진 · 거절 문구 사본 비교(`pnpm check:copies` — `gate`에 포함)
- 사용자 웹 `scripts/check-contract-copy.mjs`(`pnpm check:contract-copy`) · 어드민 `scripts/check-fixtures-copy.mjs`(`pnpm check:fixtures-copy`) — 계약 사본 ↔ 원본 바이트 비교 · `draft.json` 표시 규칙(각 레포 `gate`에 포함)
- 두 프론트 `pnpm check:contract` — 계약에서 만든 타입(`openapi-typescript … --check`)이 최신인지

## 근거 코드

- `contract/openapi.yaml` — 계약 원본(머리 설명 · 거절 enum 설명 「순서가 우선순위」)
- `src/contract-types.ts` — 거절 코드 · 상태 · 정렬 값 목록과 `CONTRACT_ENUMS`
- `test/contract-types.test.ts` — 계약 원본의 enum을 읽어 값 목록과 순서까지 비교
- `src/shop/rules.ts` — `firstOf(order, codes)`: 계약 순서에서 걸린 첫 사유
- `src/shop/orders.ts` — 주문 거절을 `firstOf(ORDER_REJECTION_CODES, codes)`로 하나 고름
- `scripts/check-copies.ts` — 반대 방향 사본 검사(원본 위치는 환경 변수 `WEB_ORIGIN`)
- `src/messages.ts` — 거절 문구 사본(머리 세 줄)
