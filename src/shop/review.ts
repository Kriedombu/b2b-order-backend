// 시험 약속(계약 x-test-only) — 검토 모드(REVIEW_MODE=1)에서만 열린다(src/api.ts가 막는다 — 일반 실행은 없는 주소처럼 404)
// 사용자 웹 목(lib/mock/staff.ts · app/api/review/*)과 같은 본문 · 응답. W4b는 얇은 한 줄에 필요한 것만:
//   testReset · testLogin · testGetClock · testSetClock · testUpdateProduct(staff/products) · testSetPrice(staff/prices). 나머지 일곱은 W5
// 담당자 동작은 실제 어드민 연산과 같은 칸 · 같은 규칙이다(어드민 CC-12) — 어드민 연산을 만들 때(W5) 같은 함수를 부르게 한다
import type { Sql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { DAY, iso, nowMs } from "../clock.ts"
import { type Reply, common, done, ok, problem } from "../reply.ts"
import { CARRIERS, seed } from "../seed.ts"
import { type Db, loadAccount, loadOrders } from "./data.ts"
import { PgCancelError } from "../pg.ts"
import * as staff from "../staff.ts"

const bad = (rules: Settings, detail: string) =>
  common(rules, 400, "BAD_REQUEST", "bad-request", detail)
const notFound = (rules: Settings, what: string) =>
  common(rules, 404, "NOT_FOUND", "not-found", `${what}이 없습니다.`)

/** 처음으로 — 시드를 다시 넣고 시계를 실제 시각으로 · 결제 대행사 흉내도 끔(세션은 남는다) */
export async function testReset(sql: Sql): Promise<Reply> {
  await seed(sql, Date.now())
  return done()
}

/** 시험 로그인 대상 확인 — 계정이 있으면 true(세션은 라우트가 연다) */
export async function accountExists(sql: Sql, id: string): Promise<boolean> {
  const [a] = await sql`select 1 from accounts where id = ${id}`
  return Boolean(a)
}

export const loginNotFound = () =>
  problem(
    404,
    "NOT_FOUND",
    "not-found",
    "계정을 찾을 수 없습니다",
    "목 데이터의 계정 id(lib/mock/fixtures/data.json)를 보내 주십시오."
  )
export const loginBadRequest = () =>
  problem(
    400,
    "BAD_REQUEST",
    "bad-request",
    "요청이 올바르지 않습니다",
    "계정 id(userId) 또는 null(손님)을 보내 주십시오."
  )

/** 시계 읽기(testGetClock · UW-14 — 계약 1.2.0) — 지금 시계와 실제 시각에서 옮긴 날수(반올림 · 고정이면 고정 시각 기준). 사용자 웹 목 clockNow와 같은 셈 */
export async function testGetClock(sql: Sql): Promise<Reply> {
  const t = await nowMs(sql)
  return ok({ now: iso(t), shiftDays: Math.round((t - Date.now()) / DAY) || 0 })
}

/** 시계 — at이면 그 시각으로 고정, shiftDays면 지금에서 옮김(고정이면 고정 시각을 옮김), 둘 다 없으면 실제 시각 */
export async function testSetClock(
  sql: Sql,
  rules: Settings,
  body: unknown
): Promise<Reply> {
  const b = (body ?? {}) as { at?: unknown; shiftDays?: unknown }
  if (typeof b.at === "string") {
    const t = Date.parse(b.at)
    if (Number.isNaN(t)) return bad(rules, "시각(at)은 ISO 8601입니다.")
    await sql`update review_clock set fixed_ms = ${t} where id = 1`
  } else if (typeof b.shiftDays === "number" && Number.isFinite(b.shiftDays)) {
    const ms = Math.round(b.shiftDays * DAY)
    await sql`update review_clock set
      fixed_ms = case when fixed_ms is null then null else fixed_ms + ${ms} end,
      shift_ms = case when fixed_ms is null then shift_ms + ${ms} else shift_ms end
      where id = 1`
  } else if (b.at == null && b.shiftDays == null) {
    await sql`update review_clock set fixed_ms = null, shift_ms = 0 where id = 1`
  } else return bad(rules, "at(시각) 또는 shiftDays(날수)를 보내 주십시오.")
  return ok({ now: iso(await nowMs(sql)) })
}

/** 결제 대행사 흉내(testSetPg · 계약 1.9.0) — down true면 거래처 바로 취소(카드 입금 대기)의 조회가 답하지 않는 것처럼 502 · false면 되돌림 */
export async function testSetPg(
  sql: Sql,
  rules: Settings,
  body: unknown
): Promise<Reply> {
  const down = (body as { down?: unknown } | undefined)?.down
  if (typeof down !== "boolean")
    return bad(rules, "down(true · false)을 보내 주십시오.")
  await sql`update review_clock set pg_down = ${down} where id = 1`
  return done()
}

const isMoney = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0

/** 상품 바꾸기 — 재고 · 판매 중지 · MOQ · 주문 단위(어드민 updateProduct). MOQ는 주문 단위의 배수(A6) */
export async function testUpdateProduct(
  sql: Sql,
  rules: Settings,
  body: unknown
): Promise<Reply> {
  const b = (body ?? {}) as Record<string, unknown>
  return sql.begin(async (tx) => {
    const [p] = await tx<{ moq: number; step: number }[]>`
      select moq, step from products where id = ${typeof b.productId === "string" ? b.productId : ""} for update`
    if (!p) return notFound(rules, "상품")
    const count = (v: unknown, min: number) =>
      v == null || (typeof v === "number" && Number.isInteger(v) && v >= min)
    if (!count(b.stock, 0) || !count(b.moq, 1) || !count(b.step, 1))
      return bad(
        rules,
        "재고(stock — 0 이상) · MOQ(moq) · 주문 단위(step — 1 이상)는 정수입니다."
      )
    if (b.discontinued != null && typeof b.discontinued !== "boolean")
      return bad(rules, "판매 중지(discontinued)는 true · false입니다.")
    const moq = (b.moq as number | null | undefined) ?? p.moq
    const step = (b.step as number | null | undefined) ?? p.step
    if (moq % step)
      return bad(rules, `MOQ ${moq}은 주문 단위 ${step}의 배수여야 합니다(A6).`)
    await tx`update products set
      moq = ${moq}, step = ${step},
      stock_qty = coalesce(${(b.stock as number | null | undefined) ?? null}::int, stock_qty),
      discontinued = coalesce(${(b.discontinued as boolean | null | undefined) ?? null}::boolean, discontinued)
      where id = ${b.productId as string}`
    return done()
  })
}

/** 가격 바꾸기 — 기본가 · 거래처 상품별 공급가(null이면 지움) · 거래처 할인율(어드민 setAccountPricing · updateProduct) */
export async function testSetPrice(
  sql: Sql,
  rules: Settings,
  body: unknown
): Promise<Reply> {
  const b = (body ?? {}) as Record<string, unknown>
  return sql.begin(async (tx) => {
    const productId = typeof b.productId === "string" ? b.productId : ""
    const [p] =
      await tx`select 1 from products where id = ${productId} for update`
    if (!p) return notFound(rules, "상품")
    if (b.listPrice != null) {
      if (!isMoney(b.listPrice) || b.listPrice === 0)
        return bad(rules, "기본가(listPrice)는 1 이상 정수(원)입니다.")
      await tx`update products set list_price = ${b.listPrice} where id = ${productId}`
    }
    if (b.accountId != null) {
      const accountId = typeof b.accountId === "string" ? b.accountId : ""
      const [a] =
        await tx`select 1 from accounts where id = ${accountId} for update`
      if (!a) return notFound(rules, "거래처")
      if ("contractPrice" in b) {
        if (b.contractPrice === null)
          await tx`delete from account_prices where account_id = ${accountId} and product_id = ${productId}`
        else if (isMoney(b.contractPrice) && b.contractPrice > 0)
          await tx`insert into account_prices (account_id, product_id, pack_price)
            values (${accountId}, ${productId}, ${b.contractPrice})
            on conflict (account_id, product_id) do update set pack_price = excluded.pack_price`
        else
          return bad(
            rules,
            "상품별 공급가(contractPrice)는 1 이상 정수(원) 또는 null입니다."
          )
      }
      if ("discountRate" in b && b.discountRate !== null) {
        const r = b.discountRate
        if (typeof r !== "number" || r < 0 || r >= 1)
          return bad(rules, "할인율(discountRate)은 0 이상 1 미만입니다.")
        await tx`update accounts set discount_rate = ${r} where id = ${accountId}`
      }
      // 거래처 가격 조건이 바뀌었다 — 판 +1(1.8.0 라-11 · 어드민 가격 창이 이 변경을 「다른 곳에서 바뀜」으로 본다)
      if (
        "contractPrice" in b ||
        ("discountRate" in b && b.discountRate !== null)
      )
        await tx`update accounts set pricing_version = pricing_version + 1 where id = ${accountId}`
    }
    return done()
  })
}

// ── 담당자 동작(W5 A2) — 어드민 연산(A4)이 같은 함수를 부른다(어드민 CC-12) ─────

/** 상태 전이표(A41)에 없는 전이 — 시험 약속 전용 code(계약 거절 enum 밖 · 목과 같다) */
const notAllowed = (detail: string) =>
  problem(
    409,
    "TRANSITION_NOT_ALLOWED",
    "transition-not-allowed",
    "지금 상태에서는 할 수 없습니다",
    detail
  )

/** 견적서 쓰기 — 품목마다 견적 단가 · 유효기한(어드민 offerQuote). 요청됨 · 도착 상태만(다시 쓰면 덮는다) */
export async function staffOfferQuote(
  sql: Sql,
  rules: Settings,
  id: string,
  body: unknown
): Promise<Reply> {
  return sql.begin(async (tx) => {
    const [q] = await tx<
      { id: string; number: string; account_id: string; status: string }[]
    >`
      select id, number, account_id, status from quotes where id = ${id} for update`
    if (!q) return notFound(rules, "견적")
    if (q.status === "converted")
      return notAllowed("이미 주문으로 바뀐 견적입니다.")
    // 거절 · 거둔 견적에는 보내지 않는다(1.10.0 — 어드민 offerQuote는 409 QUOTE_CLOSED)
    if (q.status === "rejected" || q.status === "withdrawn")
      return notAllowed("거절했거나 거래처가 거둔 견적입니다.")
    // 거래처가 같은 품목으로 다시 요청한 견적(1.11.0 · 가 — 어드민 offerQuote는 409 QUOTE_CLOSED)
    const [next] =
      await tx`select 1 from quotes where previous_quote_id = ${id}`
    if (next)
      return notAllowed("거래처가 같은 품목으로 다시 요청한 견적입니다.")
    const b = (body ?? {}) as {
      lines?: unknown
      validUntil?: unknown
      reply?: unknown
    }
    // 담당자 답(1.10.0 · 9-②) — 어드민 offerQuote와 같은 규칙(앞뒤 공백 뗌 · 빈 글은 없음 · 1,000자). 글이 아니거나 넘으면 400(시험 약속)
    const reply =
      typeof b.reply === "string" && b.reply.trim() ? b.reply.trim() : null
    if (
      (b.reply != null && typeof b.reply !== "string") ||
      (reply && reply.length > 1000)
    )
      return bad(rules, "담당자 답변(reply)은 1,000자까지 글로 보내 주십시오.")
    const lines = Array.isArray(b.lines)
      ? (b.lines as { productId?: unknown; quotedPackPrice?: unknown }[])
      : null
    const until =
      typeof b.validUntil === "string" ? Date.parse(b.validUntil) : NaN
    const priceOf = (pid: string) =>
      lines?.find((l) => l.productId === pid)?.quotedPackPrice
    const mine = await tx<{ line_no: number; product_id: string }[]>`
      select line_no, product_id from quote_lines where quote_id = ${id} order by line_no`
    if (
      !lines ||
      Number.isNaN(until) ||
      mine.some((l) => !isMoney(priceOf(l.product_id)))
    )
      return bad(
        rules,
        "견적 품목마다 견적 단가(lines[].quotedPackPrice — 0 이상 정수)와 유효기한(validUntil — ISO 8601)을 보내 주십시오."
      )
    const [a] = await tx<
      { email: string }[]
    >`select coalesce(nullif(manager_email, ''), email) as email from accounts where id = ${q.account_id}`
    await tx`update quotes set reply = ${reply} where id = ${id}`
    await staff.offerQuote(
      tx,
      { id, number: q.number, email: a!.email },
      new Map(mine.map((l) => [l.product_id, priceOf(l.product_id) as number])),
      until,
      "시험 약속",
      await nowMs(tx),
      reply
    )
    return done()
  })
}

/** 주문 줄 잠금 + 그 계정(메일) — 담당자 동작 공통 */
async function lockedOrder(tx: Db, id: string) {
  const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
  if (!o) return null
  const acc = (await loadAccount(tx, o.accountId))!
  return { o, acc }
}

/** 무통장 입금 확인(어드민 confirmTransfer) — 기한 뒤 작업 전 틈에도 받아 준다(AD-04 · 사람 확인 끝). 주문 줄을 잠가 거래처 바로 취소와 하나만 */
export async function staffConfirmTransfer(
  sql: Sql,
  rules: Settings,
  id: string
): Promise<Reply> {
  return sql.begin(async (tx) => {
    const x = await lockedOrder(tx, id)
    if (!x) return notFound(rules, "주문")
    const { o, acc } = x
    if (o.status !== "awaiting_payment" || o.payment.method !== "transfer")
      return notAllowed("무통장 입금 대기 주문이 아닙니다.")
    await staff.confirmTransfer(tx, o, acc, await nowMs(tx))
    return done()
  })
}

/** 주문 상태 넘기기(어드민 updateOrderStatus · registerShipment · completeClaim) — 상태 전이표(A41) 안에서만 */
const FROM: Record<string, string> = {
  preparing: "paid",
  shipped: "preparing",
  canceled: "cancel_requested",
  returned: "return_requested",
}

export async function staffAdvanceOrder(
  sql: Sql,
  rules: Settings,
  id: string,
  body: unknown
): Promise<Reply> {
  try {
    return await sql.begin(async (tx) => {
      const x = await lockedOrder(tx, id)
      if (!x) return notFound(rules, "주문")
      const { o, acc } = x
      const now = await nowMs(tx)
      const b = (body ?? {}) as {
        to?: unknown
        shipment?: { carrier?: unknown; trackingNo?: unknown }
      }
      const to = b.to
      if (to === "refunded") {
        // 환불 완료 — 주문 상태는 그대로, 결제만(A12 · A31)
        if (o.payment.status !== "refund_pending")
          return notAllowed("환불 대기 주문이 아닙니다.")
        await staff.advanceOrder(tx, o, acc, "refunded", null, now)
        return done()
      }
      if (to === "paid") {
        // 바로잡기(CC-10) — 출고 준비 → 결제 완료
        if (o.status !== "preparing")
          return notAllowed("출고 준비 주문만 결제 완료로 되돌릴 수 있습니다.")
        await staff.advanceOrder(tx, o, acc, "paid", null, now)
        return done()
      }
      if (to === "awaiting_payment") {
        // 바로잡기(CC-10) — 무통장 결제 완료 → 입금 대기(입금 기한 안 — 결제는 다시 대기 · 입금 시각 지움)
        if (o.status !== "paid" || o.payment.method !== "transfer")
          return notAllowed(
            "무통장 결제 완료 주문만 입금 확인을 되돌릴 수 있습니다."
          )
        if (now > Date.parse(o.payment.deadline))
          return notAllowed(
            "입금 기한이 지나 입금 확인을 되돌릴 수 없습니다(REVERT_DEADLINE_PASSED)."
          )
        await staff.advanceOrder(tx, o, acc, "awaiting_payment", null, now)
        return done()
      }
      if (typeof to !== "string" || !(to in FROM))
        return bad(
          rules,
          "to는 preparing · shipped · canceled · returned · refunded · paid · awaiting_payment 가운데 하나입니다."
        )
      if (o.status !== FROM[to])
        return notAllowed(
          `${o.status}에서 ${to}로 넘길 수 없습니다(상태 전이 A41).`
        )
      if (to === "shipped") {
        const carrier = b.shipment?.carrier
        const trackingNo = b.shipment?.trackingNo
        if (
          typeof carrier !== "string" ||
          !(carrier in CARRIERS) ||
          typeof trackingNo !== "string" ||
          !trackingNo.trim()
        )
          return bad(
            rules,
            `송장(shipment — 택배사 ${Object.keys(CARRIERS).join(" · ")} 가운데 하나 · 송장 번호)을 보내 주십시오.`
          )
        await staff.advanceOrder(
          tx,
          o,
          acc,
          "shipped",
          { carrier, trackingNo: trackingNo.trim() },
          now
        )
        return done()
      }
      await staff.advanceOrder(
        tx,
        o,
        acc,
        to as "preparing" | "canceled" | "returned",
        null,
        now
      )
      return done()
    })
  } catch (error) {
    // 결제 대행사가 받지 않음 · 답하지 않음(계약 1.3.0 — 어드민 updateOrderStatus와 같은 규칙 · CC-12) — 트랜잭션은 되돌아갔다
    if (error instanceof PgCancelError)
      return error.kind === "unavailable"
        ? problem(
            502,
            "PG_UNAVAILABLE",
            "pg-unavailable",
            "결제 대행사가 답하지 않았습니다",
            "주문은 그대로입니다. 잠시 뒤 다시 보내십시오 — 두 번 취소되지 않습니다."
          )
        : problem(
            409,
            "PG_CANCEL_FAILED",
            "pg-cancel-failed",
            "결제 대행사가 카드 취소를 받지 않았습니다",
            `${error.reason}. 주문 · 재고 · 결제는 그대로입니다.`
          )
    throw error
  }
}

/** 가입 승인 · 반려(어드민 decideSignup) — 승인 대기 계정만. 승인하면 등급(기본 B) · 판매 가능 상품 전부 */
export async function staffDecideSignup(
  sql: Sql,
  rules: Settings,
  id: string,
  body: unknown
): Promise<Reply> {
  return sql.begin(async (tx) => {
    const a = await loadAccount(tx, id, { lock: true })
    if (!a) return notFound(rules, "계정")
    if (a.status !== "pending") return notAllowed("승인 대기 계정이 아닙니다.")
    const b = (body ?? {}) as {
      approve?: unknown
      reason?: unknown
      grade?: unknown
    }
    if (typeof b.approve !== "boolean")
      return bad(rules, "approve(true · false)를 보내 주십시오.")
    const now = await nowMs(tx)
    if (b.approve) {
      const grade = typeof b.grade === "string" ? b.grade : "B"
      const grades = await tx<
        { id: string }[]
      >`select id from grades order by id`
      if (!grades.some((g) => g.id === grade))
        return bad(
          rules,
          `등급(grade)은 ${grades.map((g) => g.id).join(" · ")} 가운데 하나입니다.`
        )
      await staff.approveSignup(tx, a, grade, now)
    } else {
      if (typeof b.reason !== "string" || b.reason.trim().length < 2)
        return bad(rules, "반려 사유(reason — 2자 이상)를 보내 주십시오.")
      const reason = b.reason.trim()
      await staff.rejectSignup(tx, a, reason, now)
    }
    return done()
  })
}

/** 쪽 크기 상한(검토 도구 · 계약 밖 — 목 POST /api/review/page-size와 같다 · 판정 #4). cap(1 이상 정수) 또는 null(요청 그대로) */
export async function reviewPageSize(sql: Sql, body: unknown): Promise<Reply> {
  const cap = (body as { cap?: unknown } | undefined)?.cap
  if (
    cap !== null &&
    !(typeof cap === "number" && Number.isInteger(cap) && cap >= 1)
  )
    return problem(
      400,
      "BAD_REQUEST",
      "bad-request",
      "요청이 올바르지 않습니다",
      "쪽 크기 상한(cap)은 1 이상 정수 또는 null(상한 없음)입니다."
    )
  await sql`update review_clock set page_size_cap = ${cap} where id = 1`
  return done()
}
