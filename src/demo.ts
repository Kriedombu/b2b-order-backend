// 데모 모드(DEMO_MODE=1 · 계약 1.14.0 · docs/데모-배포.md) — 체험 계정 · 막을 동작
// 체험 계정은 여러 방문자가 함께 쓴다 — 다음 방문자를 막을 수 있는 동작만 403 DEMO_LOCKED(공통 코드), 나머지는 정각 되돌림(src/demo-reset.ts)에 맡긴다
// 데모가 아니면(DEMO_MODE 없음 · 0) 아무것도 막지 않는다 — 지금과 똑같다
import { loadConfig } from "./config.ts"

/** 체험 거래처 — 시드(db/seed/data.json)의 승인 거래처 「한빛」. 데모 모드에서 이 계정만 DEMO_PASSWORD로 로그인된다(다른 견본은 잠금) */
export const DEMO_DEALER_ID = "acc-hanbit"
/** 체험 관리자 — 관리자 시드(src/admin/seed.ts)의 최고 관리자. 데모 모드에서 견본 관리자 중 이 계정만 로그인된다 */
export const DEMO_ADMIN_EMAIL = "admin@example.com"
/** 데모의 가상 회사 — 입금 계좌 예금주(시드와 같은 값 — 관리자가 바꿔도 정각 되돌림이 이 값으로 덮는다) */
export const DEMO_DEPOSIT_HOLDER = "대런패키징"

const { demoMode } = loadConfig()

/** 데모 모드인가(프로세스 설정 — 불러올 때 한 번 읽는다) */
export const isDemo = () => demoMode
/** 이 거래처가 데모의 체험 거래처인가 — 데모가 아니면 언제나 false */
export const isDemoDealer = (accountId: string) =>
  demoMode && accountId === DEMO_DEALER_ID
/** 이 관리자가 데모의 체험 관리자인가 — 데모가 아니면 언제나 false */
export const isDemoAdmin = (email: string) =>
  demoMode && email.toLowerCase() === DEMO_ADMIN_EMAIL
