// 「지금」을 읽는 한 곳 — 날짜 판정(입금 기한 · 견적 기한 · 반품 기한 · 기간 거르기)은 모두 이것으로(인수인계 §4 「시간」).
// 검토 모드에서는 시험 시계(시험 약속 testSetClock — 표 review_clock: 고정 ms 또는 실제 시각에서 옮긴 ms)를 따른다. 일반 실행은 실제 시각 그대로(표를 읽지 않는다)
// 한국 시간(Asia/Seoul)은 고정 +09:00 — 일광 절약 시간이 없다
import type { ISql } from "postgres"

import { loadConfig } from "./config.ts"

/** 검토 모드인가 — 처음 부를 때 한 번 읽는다(불러오는 때가 아니라 — 시험이 설정을 바꾼 뒤 앱을 부르게) */
let review: boolean | null = null
const reviewMode = () => (review ??= loadConfig().reviewMode)

export const DAY = 86_400_000
const KST = 9 * 3_600_000

/** 지금(ms) — db는 연결 묶음이나 트랜잭션(같은 트랜잭션 안에서 읽으려고) */
export async function nowMs(db: ISql): Promise<number> {
  if (!reviewMode()) return Date.now()
  const [c] = await db<{ fixed: string | null; shift: string }[]>`
    select fixed_ms::text as fixed, shift_ms::text as shift from review_clock where id = 1`
  if (!c) return Date.now()
  return c.fixed !== null ? Number(c.fixed) : Date.now() + Number(c.shift)
}

/** 시각(ms)이 든 한국 날짜에 days를 더한 날의 24:00(= 다음 날 00:00 KST) — 사용자 웹 목 lib/mock/store.ts endOfKstDay와 같은 셈 */
export function endOfKstDay(ms: number, days: number): number {
  const local = new Date(ms + KST)
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() + days + 1
  )
  return midnight - KST
}

/** 한국 날짜 yymmdd(주문 · 견적 번호) */
export function kstYymmdd(ms: number): string {
  return new Date(ms + KST).toISOString().slice(2, 10).replaceAll("-", "")
}

export const iso = (ms: number) => new Date(ms).toISOString()

/** 검토 도구 쪽 크기 상한(계약 밖 · 목 POST /api/review/page-size와 같다) — 검토 모드에서만 읽는다. 없으면 null(요청 그대로) */
export async function pageSizeCap(db: ISql): Promise<number | null> {
  if (!reviewMode()) return null
  const [c] = await db<{ cap: number | null }[]>`
    select page_size_cap as cap from review_clock where id = 1`
  return c?.cap ?? null
}

/** 결제 대행사 흉내(시험 약속 testSetPg · 계약 1.9.0) — 검토 모드에서만 읽는다. 일반 실행은 늘 false(칸이 켜져 있어도) */
export async function reviewPgDown(db: ISql): Promise<boolean> {
  if (!reviewMode()) return false
  const [c] = await db<{ down: boolean }[]>`
    select pg_down as down from review_clock where id = 1`
  return c?.down ?? false
}
