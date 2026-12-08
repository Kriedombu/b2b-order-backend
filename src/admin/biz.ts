// 어드민 업무 공용 — 검토 상태 · 표기 · 조사. 어드민 레포의 목(lib/mock/biz.ts)과 화면 값(lib/b2b.ts · lib/format.ts)에서 연산이 쓰는 것만 옮겼다
// 검토 상태(머리글 x-review-state)는 어드민 목의 화면 검토 도구다 — 백엔드는 검토 모드에서만 목과 같게 흉내 낸다(판정 #4와 같은 이치)
import type { Context } from "hono"

import { loadConfig } from "../config.ts"
import { problem } from "./http.ts"

const STATES = [
  "error",
  "none",
  "empty",
  "long",
  "many",
  "resubmitted",
  "rejected",
  "conflict",
  // 결제 대행사 흉내(카드 결제의 취소 완료 · 환불 완료 — 계약 1.3.0 · 어드민 목과 같다): 받지 않음 409 · 답하지 않음 502
  "pg_fail",
  "pg_down",
  // 결제 대행사 조회 흉내(카드 결제 확인 · 담당자 취소 — 계약 1.8.0 B06 · 어드민 목과 같은 이름): 승인됨 · 승인 실패(ABORTED) · 승인 금액 다름. pg_down은 답하지 않음
  "pg_paid",
  "pg_none",
  "pg_mismatch",
  // 사진 올리기의 저장소 쓰기 실패 흉내(503 STORAGE_UNAVAILABLE — 계약 1.4.0 · 어드민 목과 같다)
  "photo_fail",
  // 거래처가 가입 신청을 취소함(1.10.0 · 정책 ⑬ — 신청 취소는 사용자 웹 연산이라 어드민 목은 이 상태로 흉내 낸다 · 어드민 목과 같은 이름)
  "canceled",
] as const
export type BizState = (typeof STATES)[number] | undefined

let review: boolean | null = null
/** 화면 상태 → 연산이 흉내 낼 상태(검토 모드가 아니면 늘 없음) */
export function stateOf(c: Context): BizState {
  review ??= loadConfig().reviewMode
  const raw = c.req.header("x-review-state")
  if (!review || !raw) return undefined
  return STATES.find((s) => s === raw)
}

export const failure = () =>
  problem(
    500,
    "INTERNAL",
    "잠시 문제가 생겼습니다",
    "서버에서 처리하지 못했습니다. 잠시 뒤 다시 시도해 주십시오."
  )

/** 긴 문자열 상태(long)의 견본 */
export const LONG_COMPANY =
  "주식회사아주긴이름을가진포장재산업소모품도매유통거래처시험용상호"
export const LONG_ADDRESS =
  "경기도 김포시 아주긴도로명주소로 1234번길 56-78 견본산업단지 제3공장동 지하 1층 물류창고 B-12호"

/** 끝 글자에 받침이 있나 — 숫자는 읽는 소리로, 한글이 아니면 없음으로(어드민 lib/b2b.ts와 같다) */
function batchim(word: string): { has: boolean; rieul: boolean } {
  const last = word.replace(/[』」)\]\s]+$/, "").slice(-1)
  if (/\d/.test(last))
    return { has: "013678".includes(last), rieul: "178".includes(last) }
  const c = last.charCodeAt(0) - 0xac00
  if (c < 0 || c > 11171) return { has: false, rieul: false }
  return { has: c % 28 !== 0, rieul: c % 28 === 8 }
}
/** 이름 뒤 조사 — 받침에 따라 */
export function josa(
  word: string,
  pair: "을/를" | "은/는" | "이/가" | "이면/면" | "으로/로"
): string {
  const [withB, withoutB] = pair.split("/")
  const b = batchim(word)
  const use = pair === "으로/로" ? b.has && !b.rieul : b.has
  return `${word}${use ? withB : withoutB}`
}

export const formatNumber = (n: number) => n.toLocaleString("ko-KR")
export const formatWon = (n: number) => `${formatNumber(n)}원`
/** 할인율 — 0.075 → 「7.5%」 · 0 → 「없음」 */
export const formatRate = (r: number) =>
  r > 0 ? `${Math.round(r * 10_000) / 100}%` : "없음"

/** 판매 가능 상품 둘이 같은가 — 순서와 무관하게 */
export function sameOffer(
  a: { mode: string; except: string[]; categories: string[] },
  b: { mode: string; except: string[]; categories: string[] }
): boolean {
  const set = (x: string[]) => [...new Set(x)].sort().join("\u0000")
  return (
    a.mode === b.mode &&
    set(a.except) === set(b.except) &&
    set(a.categories) === set(b.categories)
  )
}

const DATE_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})
/** 날짜 — 「2026-10-21」(서울 시각의 날짜 · 어드민 lib/format.ts formatDate와 같다) */
export function formatDate(v: number | Date): string {
  return DATE_PARTS.format(v instanceof Date ? v : new Date(v))
}
