// 주문(계약 placeOrder · getOrder · listOrders · cancelOrder) — 사용자 웹 목 lib/mock/commerce.ts와 같은 판정
// 주문 제출(가장 위험한 명령 — 얇은 한 줄): 단가는 이 순간 줄에 고정(A7 · A37) · 서버가 금액을 다시 계산해 화면 합계와 다르면 409 PRICE_CHANGED(다른 거절이 없을 때만) ·
//   재고는 이 순간 판정하고 뺀다(A27) · 거절 사유가 여럿이면 계약 OrderRejectionCode 순서로 하나 · 결제 기한을 저장(A40 — 주문한 한국 날짜 + 기한 일수 24:00)
// 동시성은 DB가 지킨다(docs/adr/0001-concurrency-guarded-by-database.md):
//   - 계정 줄 잠금 — 같은 계정의 두 제출(다른 키)이 같은 장바구니로 두 주문을 만들지 않는다
//   - 상품 줄 잠금(id 순) — 다른 계정의 동시 주문이 같은 재고를 함께 읽지 않는다 · 재고 칸은 음수 금지 제약(마지막 방어)
//   - 견적서 하나에 전환 한 번(A8) — 견적 줄 잠금 + 고유 색인 orders_one_per_quote
//   - 같은 키 동시 — src/idempotency.ts(키 줄에서 둘째가 기다린다)
import { needReauth } from "./account.ts"
import { matches } from "../search.ts"
import { isBank, isPhone } from "./rules.ts"
import type { Sql, TransactionSql } from "postgres"

import {
  ORDER_REJECTION_CODES,
  ORDER_STATUSES,
  type OrderRejectionCode,
  type OrderStatus,
  type Settings,
} from "../contract-types.ts"
import {
  endOfKstDay,
  iso,
  kstYymmdd,
  nowMs,
  pageSizeCap,
  reviewPgDown,
} from "../clock.ts"
import { Unremembered, remembered } from "../idempotency.ts"
import { logLine } from "../log.ts"
import {
  cancelOutcome,
  cancelPayment,
  confirmPayment,
  isSetupFault,
  lookupByOrderId,
  pgReady,
  receiptOf,
} from "../pg.ts"
import { type Reply, common, ok, reject } from "../reply.ts"
import { reportError } from "../sentry.ts"
import {
  type Account,
  type Db,
  type Order,
  loadAccount,
  loadOrders,
  loadProducts,
  type Product,
} from "./data.ts"
import { addLines, cartItems, toCart } from "./cart.ts"
import { noticeTo, sendMail } from "./mail.ts"
import { paginate } from "./products.ts"
import {
  INT_MAX,
  QTY_MAX,
  actionsOf,
  firstOf,
  offered,
  payable,
  priceFor,
  refundAccountView,
  returnDeadlineOf,
  totalsOf,
} from "./rules.ts"
import {
  type MailText,
  cardGuide,
  cardPaidMail,
  dealerCanceledMail,
  orderPlacedMail,
  transferGuide,
} from "../mail-copy.ts"

// ── 응답 모양 ─────────────────────────────────────────────

export function toOrderSummary(o: Order, rules: Settings) {
  const awaiting = o.status === "awaiting_payment"
  return {
    id: o.id,
    number: o.number,
    status: o.status,
    placedAt: o.placedAt,
    total: o.totals.total,
    lineCount: o.lines.length,
    firstLineName: o.lines[0]?.name ?? "",
    // 견적에서 온 주문(1.11.0 · 다 — 목록 「견적 주문」 링크 · 주문이 취소돼도 남는다)
    quoteId: o.quoteId,
    payment: {
      method: o.payment.method,
      status: o.payment.status,
      amount: o.totals.total,
      ...paymentInfoOf(o, rules),
      deadline: awaiting ? o.payment.deadline : null,
      paidAt: o.payment.paidAt,
      failReason: o.payment.failReason,
    },
  }
}

/** 결제의 입금 계좌 · 환불 · 영수증 칸(1.10.0 — 거래처 · 관리자 응답이 같이 쓴다).
 *  입금 계좌는 주문 때 사본(N01) — 사본이 없는 무통장 주문(마이그레이션 전 시험 자료)은 지금 설정 값 · 환불 금액은 주문 합계 전액(A13 — 환불한 때가 있으면) */
export function paymentInfoOf(o: Order, rules: Settings) {
  return {
    depositTo:
      o.payment.method === "transfer"
        ? (o.payment.depositTo ?? { ...rules.depositAccount })
        : null,
    refundAmount: o.payment.refundedAt ? o.totals.total : null,
    refundedAt: o.payment.refundedAt,
    receiptUrl: o.payment.receiptUrl,
  }
}

export function toOrderDetail(o: Order, rules: Settings, now: number) {
  const until = returnDeadlineOf(o, rules.returnPeriodDays)
  return {
    ...toOrderSummary(o, rules),
    lines: o.lines,
    totals: o.totals,
    shipping: o.shipping,
    memo: o.memo,
    priceSource: o.priceSource,
    shipment: o.shipment,
    // 환불 계좌는 늘 가린다(1.8.0 B09 · 결정 R05 — 거래처 화면)
    claim: o.claim && {
      ...o.claim,
      refundAccount: refundAccountView(o.claim.refundAccount, false),
    },
    actions: actionsOf(o, now, rules.returnPeriodDays),
    returnDeadline: until === null ? null : iso(until),
    history: o.history,
    lastClaim: o.lastClaim,
  }
}

const notFoundOrder = (rules: Settings) =>
  common(
    rules,
    404,
    "NOT_FOUND",
    "not-found",
    "주문을 찾을 수 없습니다. 주문 내역에서 다시 찾아 주십시오."
  )

async function ownOrder(
  db: Db,
  acc: Account,
  id: string,
  { lock = false } = {}
): Promise<Order | undefined> {
  const [o] = await loadOrders(db, db`id = ${id} and account_id = ${acc.id}`, {
    lock,
  })
  return o
}

/** 주문 메일(A16) — 보낼 메일 표에 쌓는다. 글은 src/mail-copy.ts(6차 고침 24) */
export async function mailOrder(
  db: Db,
  acc: Account,
  mail: MailText,
  now: number
) {
  await sendMail(db, noticeTo(acc), mail.subject, mail.body, now)
}

// ── 조회 ───────────────────────────────────────────────────

export async function getOrder(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string
): Promise<Reply> {
  const o = await ownOrder(sql, acc, id)
  return o
    ? ok(toOrderDetail(o, rules, await nowMs(sql)))
    : notFoundOrder(rules)
}

const isDate = (v: string | undefined) =>
  v === undefined ||
  (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)))

export async function listOrders(
  sql: Sql,
  rules: Settings,
  acc: Account,
  query: {
    status?: string
    from?: string
    to?: string
    /** 주문번호 · 품목 이름 · 품번(1.10.0 · 단골-06 — 50자) */
    q?: string
    page?: number
    size?: number
  }
): Promise<Reply> {
  const { status, from, to, q } = query
  if (
    (q !== undefined && q.length > 50) ||
    (status !== undefined &&
      !(ORDER_STATUSES as readonly string[]).includes(status)) ||
    !isDate(from) ||
    !isDate(to)
  )
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-query",
      "상태(status) · 기간(from · to — YYYY-MM-DD) 값을 확인해 주십시오."
    )
  // 기간은 한국 날짜로(A40) — 둘 다 포함
  const day = (isoText: string) => kstYymmdd(Date.parse(isoText))
  const short = (d: string) => d.slice(2).replaceAll("-", "")
  const rows = (
    await loadOrders(
      sql,
      sql`account_id = ${acc.id} ${status ? sql`and status = ${status}` : sql``}`
    )
  )
    .filter((o) => !from || day(o.placedAt) >= short(from))
    .filter((o) => !to || day(o.placedAt) <= short(to))
    .filter(
      (o) =>
        !q?.trim() ||
        matches(q, o.number, ...o.lines.flatMap((l) => [l.name, l.sku]))
    )
  return paginate(
    rules,
    rows.map((o) => toOrderSummary(o, rules)),
    query,
    await pageSizeCap(sql)
  )
}

// ── 주문 제출 ──────────────────────────────────────────────

const isText = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && v.trim().length >= min && v.length <= max

/** 주소 — 틀리면 null */
export function addressOf(v: Record<string, unknown> | undefined) {
  if (!v) return null
  const { receiver, phone, zip, address, detail } = v
  if (
    !isText(receiver, 1, 30) ||
    !isPhone(phone) ||
    typeof zip !== "string" ||
    !/^[0-9]{5}$/.test(zip) ||
    !isText(address, 1, 120) ||
    !(detail == null || (typeof detail === "string" && detail.length <= 60))
  )
    return null
  return {
    receiver,
    phone,
    zip,
    address,
    detail: (detail as string | null | undefined) ?? null,
  }
}

/** 주문 때 동의한 약관 판(A37 스냅샷) — 빠지면 빈 목록, 틀리면 null */
function agreementsOf(v: unknown): { doc: string; version: string }[] | null {
  if (v == null) return []
  if (!Array.isArray(v)) return null
  const fine = v.every(
    (a: { doc?: unknown; version?: unknown }) =>
      (a?.doc === "terms" || a?.doc === "privacy") &&
      typeof a.version === "string"
  )
  return fine
    ? (v as { doc: string; version: string }[]).map((a) => ({
        doc: a.doc,
        version: a.version,
      }))
    : null
}

type PlaceBody = {
  source?: { kind?: unknown; quoteId?: unknown }
  shipping?: Record<string, unknown>
  memo?: unknown
  payMethod?: unknown
  expectedTotal?: unknown
  expectedLines?: unknown
  agreements?: unknown
}

type SeenLine = { productId: string; quantity: number; packPrice: number }
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v)
/** 계약 ExpectedLine[] — 화면이 보인 줄(1.7.0 · B02 · B03). 칸이 틀리거나 같은 상품이 두 번이면 null */
function expectedLinesOf(v: unknown): SeenLine[] | null {
  if (!Array.isArray(v)) return null
  const out: SeenLine[] = []
  const ids = new Set<string>()
  for (const x of v as Record<string, unknown>[]) {
    if (
      !x ||
      typeof x.productId !== "string" ||
      ids.has(x.productId) ||
      !isInt(x.quantity) ||
      x.quantity < 1 ||
      x.quantity > QTY_MAX ||
      !isInt(x.packPrice) ||
      x.packPrice < 0
    )
      return null
    ids.add(x.productId)
    out.push({
      productId: x.productId,
      quantity: x.quantity,
      packPrice: x.packPrice,
    })
  }
  return out
}

/** 견적 상태 — 기한 지남(expired)은 저장하지 않고 조회 때 계산(A8) */
const quoteStatusOf = (
  q: { status: string; valid_until: Date | null },
  now: number
) =>
  q.status === "offered" && q.valid_until && q.valid_until.getTime() < now
    ? "expired"
    : q.status

export async function placeOrder(
  sql: Sql,
  rules: Settings,
  acc: Account,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(sql, rules, `order:${acc.id}`, key, body, async (tx) => {
    const b = (body ?? {}) as PlaceBody
    const kind = b.source?.kind
    const shipping = addressOf(b.shipping)
    const agreements = agreementsOf(b.agreements)
    const seen = expectedLinesOf(b.expectedLines)
    if (
      !seen ||
      (kind !== "cart" &&
        !(kind === "quote" && typeof b.source?.quoteId === "string")) ||
      !shipping ||
      (b.payMethod !== "transfer" && b.payMethod !== "card") ||
      !(
        typeof b.expectedTotal === "number" && Number.isInteger(b.expectedTotal)
      ) ||
      !(
        b.memo == null ||
        (typeof b.memo === "string" && b.memo.length <= 200)
      ) ||
      !agreements
    )
      return common(
        rules,
        400,
        "BAD_REQUEST",
        "bad-request",
        "주문 출처 · 배송지(받는 분 · 연락처 · 우편번호 5자리 · 주소) · 결제 수단 · 화면 합계(expectedTotal) · 화면이 본 줄(expectedLines — 상품 id · 수량 · 묶음 단가, 같은 상품은 한 번)을 확인해 주십시오."
      )
    const method = b.payMethod
    // 계정 줄을 잠근다 — 같은 계정의 제출은 하나씩(장바구니 하나로 두 주문 금지)
    const me = (await loadAccount(tx, acc.id, { lock: true }))!
    // 잠근 뒤 상태를 다시 본다 — 정지와 같은 순간에 들어온 주문(1.10.0 · 8-①)
    if (me.status !== "approved")
      return common(rules, 403, "ACCOUNT_SUSPENDED", "account-suspended")
    // 필수 동의(terms · privacy)의 지금 판 — 빠지거나 옛 판이면 409 AGREEMENT_REQUIRED(1.10.0 · 합본 R07 — 가입과 같은 규칙)
    if (
      rules.documents.some(
        (d) =>
          !agreements.some((a) => a.doc === d.doc && a.version === d.version)
      )
    )
      return kind === "quote"
        ? reject(
            rules,
            "quoteOrder",
            409,
            "AGREEMENT_REQUIRED",
            "order-rejected"
          )
        : reject(rules, "order", 409, "AGREEMENT_REQUIRED", "order-rejected")
    const now = await nowMs(tx)

    // 줄 — 장바구니(지금 거래처 가격) 또는 견적서(견적 단가 — A9)
    const [quote] =
      kind === "quote"
        ? await tx<
            {
              id: string
              status: string
              valid_until: Date | null
            }[]
          >`select id, status, valid_until from quotes
            where id = ${b.source!.quoteId as string} and account_id = ${me.id} for update`
        : []
    if (kind === "quote" && !quote)
      return common(
        rules,
        404,
        "NOT_FOUND",
        "not-found",
        "견적을 찾을 수 없습니다. 견적 내역에서 다시 찾아 주십시오."
      )
    const raw =
      kind === "cart"
        ? (await cartItems(tx, me.id)).map((c) => ({
            productId: c.productId,
            quantity: c.quantity,
            quoted: null as number | null,
          }))
        : (
            await tx<
              {
                product_id: string
                quantity: number
                quoted_pack_price: number | null
              }[]
            >`select product_id, quantity, quoted_pack_price from quote_lines
              where quote_id = ${quote!.id} order by line_no`
          ).map((l) => ({
            productId: l.product_id,
            quantity: l.quantity,
            quoted: l.quoted_pack_price ?? 0,
          }))
    // 상품 줄 잠금(id 순) — 재고를 이 트랜잭션이 끝날 때까지 다른 주문이 못 읽고 쓴다
    const products = new Map(
      (
        await loadProducts(
          tx,
          raw.map((r) => r.productId),
          { lock: true }
        )
      ).map((p) => [p.id, p])
    )
    const items = raw.map((r) => {
      const p = products.get(r.productId)
      return {
        p,
        productId: r.productId,
        quantity: r.quantity,
        packPrice: r.quoted ?? (p ? priceFor(me, p).packPrice : 0),
      }
    })

    const codes: OrderRejectionCode[] = []
    const hits: Partial<Record<OrderRejectionCode, string[]>> = {}
    const hit = (code: OrderRejectionCode, productId?: string) => {
      if (!codes.includes(code)) codes.push(code)
      if (productId) (hits[code] ??= []).push(productId)
    }
    if (!me.permissions[method]) hit("PAY_METHOD_NOT_ALLOWED")
    if (kind === "cart" && !items.length) hit("CART_EMPTY")
    if (quote) {
      const qs = quoteStatusOf(quote, now)
      // 견적서가 없는 견적 — 요청됨 · 거절 · 거둠(1.10.0 · 9-① · 9-③ — 새 코드 없이 같은 코드). 0원 줄(400)보다 먼저
      if (qs === "requested" || qs === "rejected" || qs === "withdrawn")
        hit("QUOTE_NOT_OFFERED")
      if (qs === "expired") hit("QUOTE_EXPIRED")
      if (qs === "converted") hit("QUOTE_ALREADY_CONVERTED")
    }
    for (const it of items) {
      const p = it.p
      if (!p || p.discontinued || !offered(me, p))
        hit("LINE_UNAVAILABLE", it.productId)
      // 견적에서 온 주문은 견적서 수량 그대로 — 견적 뒤 MOQ · 주문 단위가 바뀌어도 다시 보지 않는다(B05 · Q33 · 1.8.0). 재고 · 판매 중지 · 공개는 그대로 본다
      else if (
        kind !== "quote" &&
        (it.quantity < p.moq || it.quantity % p.step)
      )
        hit("QTY_RULE", it.productId)
      else if (it.quantity > p.stockQty) hit("OUT_OF_STOCK", it.productId)
    }
    // 화면이 본 줄과 지금 줄(B02 · B03 · 1.7.0) — 상품 · 수량이 다르면 LINES_CHANGED, 같은데 단가가 다르면 PRICE_CHANGED.
    // 전에는 합계 하나만 맞춰, 합계가 같으면 다른 품목 · 다른 단가로 조용히 주문됐다
    const seenById = new Map(seen.map((l) => [l.productId, l]))
    const currentIds = new Set(items.map((i) => i.productId))
    for (const it of items) {
      const s = seenById.get(it.productId)
      if (!s || s.quantity !== it.quantity) hit("LINES_CHANGED", it.productId)
    }
    for (const s of seen)
      if (!currentIds.has(s.productId)) hit("LINES_CHANGED", s.productId)
    if (!codes.includes("LINES_CHANGED"))
      for (const it of items)
        if (seenById.get(it.productId)!.packPrice !== it.packPrice)
          hit("PRICE_CHANGED", it.productId)
    const totals = totalsOf(items, rules.vatRate)
    // 0원 줄은 받지 않는다(C01 · 결정 Q11) — 할인율 · 견적 단가 입력에서 막지만, 그 뒤에 기본가를 낮춘 상품 등이 남을 수 있다
    if (!codes.length && items.some((i) => i.packPrice < 1))
      return common(
        rules,
        400,
        "BAD_REQUEST",
        "bad-request",
        "0원인 품목이 있어 주문할 수 없습니다 — 담당자에게 가격 확인을 요청해 주십시오."
      )
    // 합계 · 줄 합계 칸이 DB integer — 넘으면 저장에서 500이었다(B04). 줄 합계 ≤ 소계 ≤ 합계라 합계 하나로 막힌다
    if (!codes.length && totals.total > INT_MAX)
      return common(
        rules,
        400,
        "BAD_REQUEST",
        "bad-request",
        `한 주문의 합계는 ${INT_MAX.toLocaleString("ko-KR")}원을 넘을 수 없습니다 — 나눠서 주문해 주십시오.`
      )
    if (!codes.length && totals.total !== b.expectedTotal) hit("PRICE_CHANGED")
    if (codes.length) {
      const code = firstOf(ORDER_REJECTION_CODES, codes)
      const extra = {
        ...(hits[code] ? { productIds: hits[code] } : {}),
        ...(code === "PRICE_CHANGED" || code === "LINES_CHANGED"
          ? { totals }
          : {}),
      }
      // 견적에서 온 주문서는 수량 칸 · 삭제가 없다 — 거절 글은 견적 기준(B15 · 1.7.0 quoteOrder 묶음)
      return kind === "quote"
        ? reject(rules, "quoteOrder", 409, code, "order-rejected", extra)
        : reject(rules, "order", 409, code, "order-rejected", extra)
    }

    const { id } = await createOrder(
      tx,
      rules,
      me,
      {
        items: items.map(({ p, quantity, packPrice }) => ({
          p: p!,
          quantity,
          packPrice,
        })),
        totals,
        shipping,
        memo: (b.memo as string | null | undefined) ?? null,
        priceSource: kind === "quote" ? "quote" : "cart",
        quoteId: quote?.id ?? null,
        method,
        agreements,
        createdBy: null,
      },
      now
    )
    if (kind === "cart")
      await tx`delete from cart_lines where account_id = ${me.id}`
    if (quote)
      await tx`update quotes set status = 'converted', order_id = ${id}, converted_at = ${new Date(now)} where id = ${quote.id}`
    const [order] = await loadOrders(tx, tx`id = ${id}`)
    return ok(toOrderDetail(order!, rules, now), 201)
  })
}

/** 주문을 만든다(접수) — 거래처 주문(placeOrder)과 관리자 일괄 등록(1.10.0 · 요청서 3)이 같이 쓴다. 판정은 부르는 쪽이 끝낸 뒤.
 *  재고를 뺀다(잠근 줄 · 음수 금지 제약) · 번호 · 주문 · 줄 · 이력 · 거래처 메일 */
export async function createOrder(
  tx: TransactionSql,
  rules: Settings,
  acc: Account,
  o: {
    items: { p: Product; quantity: number; packPrice: number }[]
    totals: { subtotal: number; vat: number; shipping: number; total: number }
    shipping: {
      receiver: string
      phone: string
      zip: string
      address: string
      detail: string | null
    }
    memo: string | null
    priceSource: "cart" | "quote" | "admin"
    quoteId: string | null
    method: "transfer" | "card"
    agreements: { doc: string; version: string }[]
    createdBy: string | null
  },
  now: number
): Promise<{ id: string; number: string }> {
  for (const it of o.items)
    await tx`update products set stock_qty = stock_qty - ${it.quantity} where id = ${it.p.id}`
  const [seq] = await tx<
    { n: string }[]
  >`select nextval('order_seq')::text as n`
  const n = seq!.n
  const id = `or-${n}`
  const number = `${kstYymmdd(now)}-${n.padStart(4, "0")}`
  const placed = new Date(now)
  await insertOrder(tx, {
    id,
    number,
    accountId: acc.id,
    placed,
    totals: o.totals,
    shipping: o.shipping,
    memo: o.memo,
    priceSource: o.priceSource,
    quoteId: o.quoteId,
    method: o.method,
    deadline: new Date(endOfKstDay(now, rules.transferDeadlineDays)),
    // 입금 계좌는 주문 때 값을 남긴다(N01 — 운영 설정을 바꿔도 접수된 주문은 그대로)
    depositTo: o.method === "transfer" ? { ...rules.depositAccount } : null,
    createdBy: o.createdBy,
    agreements: o.agreements.map((g) => ({ ...g, at: placed.toISOString() })),
    lines: o.items.map(({ p, quantity, packPrice }) => ({
      productId: p.id,
      sku: p.sku,
      name: p.name,
      spec: p.spec,
      pack: { per: p.pack.per, unit: p.pack.unit },
      packPrice,
      quantity,
      lineTotal: packPrice * quantity,
      returnable: p.returnable,
    })),
  })
  const dep = rules.depositAccount
  await mailOrder(
    tx,
    acc,
    orderPlacedMail(
      number,
      o.method === "transfer"
        ? transferGuide(
            dep,
            o.totals.total,
            iso(endOfKstDay(now, rules.transferDeadlineDays))
          )
        : cardGuide(o.totals.total)
    ),
    now
  )
  return { id, number }
}

async function insertOrder(
  tx: TransactionSql,
  o: {
    id: string
    number: string
    accountId: string
    placed: Date
    totals: { subtotal: number; vat: number; shipping: number; total: number }
    shipping: {
      receiver: string
      phone: string
      zip: string
      address: string
      detail: string | null
    }
    memo: string | null
    priceSource: "cart" | "quote" | "admin"
    quoteId: string | null
    method: "transfer" | "card"
    deadline: Date
    /** 무통장 입금 계좌 사본(N01) */
    depositTo: { bank: string; number: string; holder: string } | null
    /** 관리자 일괄 등록이면 만든 관리자 이름 */
    createdBy?: string | null
    agreements: { doc: string; version: string; at: string }[]
    lines: Order["lines"]
  }
) {
  await tx`insert into orders ${tx({
    id: o.id,
    number: o.number,
    account_id: o.accountId,
    status: "awaiting_payment",
    placed_at: o.placed,
    subtotal: o.totals.subtotal,
    vat: o.totals.vat,
    shipping_fee: o.totals.shipping,
    total: o.totals.total,
    ship_receiver: o.shipping.receiver,
    ship_phone: o.shipping.phone,
    ship_zip: o.shipping.zip,
    ship_address: o.shipping.address,
    ship_detail: o.shipping.detail,
    memo: o.memo,
    price_source: o.priceSource,
    quote_id: o.quoteId,
    pay_method: o.method,
    pay_status: "pending",
    pay_deadline: o.deadline,
    deposit_to: o.depositTo ? tx.json(o.depositTo) : null,
    created_by: o.createdBy ?? null,
    agreements: tx.json(o.agreements),
  })}`
  await tx`insert into order_lines ${tx(
    o.lines.map((l, i) => ({
      order_id: o.id,
      line_no: i + 1,
      product_id: l.productId,
      sku: l.sku,
      name: l.name,
      spec: l.spec,
      pack_per: l.pack.per,
      pack_unit: l.pack.unit,
      pack_price: l.packPrice,
      quantity: l.quantity,
      line_total: l.lineTotal,
      returnable: l.returnable,
    }))
  )}`
  await tx`insert into order_history (order_id, status, at) values (${o.id}, 'awaiting_payment', ${o.placed})`
}

// ── 주문 명령 ──────────────────────────────────────────────

/** 상태를 넘기고 이력에 남긴다 */
export async function move(
  tx: Db,
  id: string,
  status: OrderStatus,
  now: number
) {
  await tx`update orders set status = ${status} where id = ${id}`
  await tx`insert into order_history (order_id, status, at) values (${id}, ${status}, ${new Date(now)})`
}

/** 열린 요청을 거절 · 거둠으로 닫고 주문을 요청 전 상태로(1.10.0 · 6-① · 6-②) — 부르는 쪽이 주문 줄을 잠그고 요청 상태를 판정한 뒤.
 *  열린 요청 거울(claim_*)은 비운다(요청 기록은 order_claims에 남는다) · 이력에 사건 줄 · 돌아간 상태를 돌려준다 */
export async function closeClaim(
  tx: Db,
  o: Order,
  outcome: "rejected" | "withdrawn",
  reason: string | null,
  by: string | null,
  now: number
): Promise<OrderStatus> {
  const [c] = await tx<{ id: string; prev_status: OrderStatus }[]>`
    select id, prev_status from order_claims where order_id = ${o.id} and outcome is null for update`
  const back: OrderStatus =
    c?.prev_status ?? (o.status === "return_requested" ? "shipped" : "paid")
  if (c)
    await tx`update order_claims set outcome = ${outcome}, outcome_reason = ${reason},
      outcome_at = ${new Date(now)}, outcome_by = ${by} where id = ${c.id}`
  await tx`update orders set status = ${back}, claim_kind = null, claim_reason = null,
    claim_refund_account = null, claim_requested_at = null where id = ${o.id}`
  await note(
    tx,
    o.id,
    back,
    outcome === "rejected" ? "claim_rejected" : "claim_withdrawn",
    now
  )
  return back
}

/** 상태가 바뀌지 않는 일을 이력에 한 줄(1.10.0 · 마-11 — 송장 고침 · 환불 완료 · 요청 거절 · 거둠은 move가 상태와 함께) */
export async function note(
  tx: Db,
  id: string,
  status: OrderStatus,
  event: "shipment_updated" | "refunded" | "claim_rejected" | "claim_withdrawn",
  now: number
) {
  await tx`insert into order_history (order_id, status, at, event) values (${id}, ${status}, ${new Date(now)}, ${event})`
}

/** 재고 되돌리기(A27 — 거래처 취소 · 자동 취소 · 담당자 취소 완료) */
export async function restock(tx: Db, o: Order) {
  for (const l of o.lines)
    await tx`update products set stock_qty = stock_qty + ${l.quantity} where id = ${l.productId}`
}

/**
 * 바로 취소 — 입금 대기만(A11) · 재고를 되돌린다. 주문 줄을 잠그고 판정한다(담당자 입금 확인과 함께 와도 하나만 — 브라우저 점검 8).
 * 카드는 취소 전에 결제 대행사에 조회한다(1.8.0 B06 · 결정 12-3 — 변경안 3절 권고): 승인됨(승인 유실)이면 전액 취소한 뒤 취소 · 승인 없음이면 그냥 취소.
 * 조회 · 결제 대행사 취소가 답하지 않으면 취소하지 않고 502 PG_UNAVAILABLE(계약 1.9.0) — 운영 로그 ERROR · 오류 추적 뒤 재전송 기록 밖에서 답한다
 * (기억하지 않음 — 같은 키로 다시 보내면 다시 조회 · 어드민 Unremembered와 같은 꼴). 결제 대행사가 취소를 받지 않거나 우리 설정 잘못이면 던진다(500 — 결정 9절 1).
 * 결제 키가 없으면(pgReady 거짓) 우리 서버로 승인이 날 수 없어 조회하지 않는다
 */
export async function cancelOrder(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  key: string | null
): Promise<Reply> {
  try {
    return await cancelRemembered(sql, rules, acc, id, key)
  } catch (error) {
    if (error instanceof Unremembered) return error.reply
    throw error
  }
}

/** 결제 대행사가 답하지 않음 — 운영 로그 ERROR · 오류 추적(onError가 하던 일) 뒤 502를 기억하지 않고 던진다(cancelOrder가 바깥에서 답한다) */
function pgUnavailable(rules: Settings, log: string): never {
  logLine("ERROR", log)
  reportError(new Error(log))
  throw new Unremembered(
    reject(rules, "orderAction", 502, "PG_UNAVAILABLE", "order-action-rejected")
  )
}

function cancelRemembered(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `cancel:${acc.id}:${id}`,
    key,
    null,
    async (tx) => {
      const o = await ownOrder(tx, acc, id, { lock: true })
      if (!o) return notFoundOrder(rules)
      if (o.status !== "awaiting_payment")
        return reject(
          rules,
          "orderAction",
          409,
          "NOT_CANCELABLE",
          "order-action-rejected"
        )
      const now = await nowMs(tx)
      let refundedKey: string | null = null
      // 검토 모드 흉내(testSetPg — 1.9.0): 결제 키가 없어도 조회가 답하지 않는 것처럼
      if (o.payment.method === "card" && (await reviewPgDown(tx)))
        pgUnavailable(
          rules,
          `거래처 바로 취소 — 결제 대행사 조회 unavailable(검토 흉내 testSetPg) · 주문 ${o.id} — 취소하지 않음`
        )
      if (o.payment.method === "card" && pgReady()) {
        const pg = await lookupByOrderId(o.number)
        const log = (kind: string, detail: string) =>
          `거래처 바로 취소 — 결제 대행사 조회 ${kind} · 주문 ${o.id} · ${detail} — 승인됐을 수 있어 취소하지 않음`
        if (pg.kind === "unavailable")
          pgUnavailable(rules, log(pg.kind, pg.log))
        if (pg.kind === "setup") throw new Error(log(pg.kind, pg.log))
        if (pg.kind === "approved" && pg.paymentKey) {
          const r = await cancelPayment(
            pg.paymentKey,
            "거래처 취소(입금 대기 — 승인 유실)",
            `cancel-${o.id}`
          )
          const out = cancelOutcome(r)
          const failed = `거래처 바로 취소 — 결제 대행사 취소 ${out.kind} · 주문 ${o.id} · ${r.ok ? "" : `${r.status} ${r.code}`} — 취소하지 않음`
          if (out.kind === "unavailable") pgUnavailable(rules, failed)
          if (out.kind !== "ok") throw new Error(failed)
          refundedKey = pg.paymentKey
          logLine(
            "WARNING",
            `거래처 바로 취소 — 결제 대행사에 승인된 카드 결제(승인 유실)를 전액 취소함 · 주문 ${o.id}`
          )
        }
      }
      await move(tx, o.id, "canceled", now)
      // 승인 유실 결제는 우리 장부에 결제된 적이 없다(paid_at 없음) — 매출 · 환불 집계에 넣지 않고 결제 키만 남긴다
      await tx`update orders set pay_status = 'canceled', pay_key = coalesce(${refundedKey}, pay_key) where id = ${o.id}`
      // 재고 줄은 id 순으로 잠그며 되돌린다(주문 제출과 같은 잠금 순서 — 교착 없게)
      await loadProducts(
        tx,
        o.lines.map((l) => l.productId),
        { lock: true }
      )
      await restock(tx, o)
      await mailOrder(
        tx,
        acc,
        dealerCanceledMail(o.number, Boolean(refundedKey)),
        now
      )
      const [after] = await loadOrders(tx, tx`id = ${o.id}`)
      return ok(toOrderDetail(after!, rules, now))
    }
  )
}

// ── 취소 요청 · 반품 요청 · 재주문 · 결제 내역 ─────────────────

/** 결제 실패 사유 저장 상한(합본 R15) */
const FAIL_REASON_MAX = 200
/** 결제사 결제 키 꼴(합본 N06) */
const PAYMENT_KEY_RE = /^[A-Za-z0-9_-]{1,200}$/

type Bank = { bank: string; number: string; holder: string }
/** BankAccount — 없음(null · 빠짐)은 null, 틀리면 false */
function bankOf(v: unknown): Bank | null | false {
  if (v == null) return null
  const b = v as Partial<Bank>
  return isBank(b.bank) &&
    typeof b.number === "string" &&
    /^[0-9-]{6,20}$/.test(b.number) &&
    (b.number.match(/[0-9]/g)?.length ?? 0) >= 6 &&
    isText(b.holder, 1, 30)
    ? { bank: b.bank, number: b.number, holder: b.holder }
    : false
}

function claimOf(body: unknown) {
  const b = (body ?? {}) as { reason?: unknown; refundAccount?: unknown }
  const refund = bankOf(b.refundAccount)
  if (!isText(b.reason, 2, 300) || refund === false) return null
  return { reason: b.reason.trim(), refund }
}

/** 주문 명령 공통 — 재전송 기록(목 orderCommand와 같은 범위) · 내 주문 줄을 잠그고(없으면 404) 판정 */
function orderCommand(
  sql: Sql,
  rules: Settings,
  acc: Account,
  name: string,
  id: string,
  key: string | null,
  body: unknown,
  run: (tx: TransactionSql, o: Order, now: number) => Promise<Reply>
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `${name}:${acc.id}:${id}`,
    key,
    body,
    async (tx) => {
      const o = await ownOrder(tx, acc, id, { lock: true })
      if (!o) return notFoundOrder(rules)
      return run(tx, o, await nowMs(tx))
    }
  )
}

const badClaim = (rules: Settings) =>
  common(
    rules,
    400,
    "BAD_REQUEST",
    "bad-request",
    "사유(2-300자)와 환불 계좌 형식을 확인해 주십시오."
  )
const actionReject = (
  rules: Settings,
  code:
    | "NOT_REQUESTABLE"
    | "ALREADY_REQUESTED"
    | "RETURN_PERIOD_OVER"
    | "NON_RETURNABLE"
    | "REFUND_ACCOUNT_REQUIRED"
    // 1.10.0 — 글은 사용자 웹 문구 원본(lib/api/messages.ts)에서 사본으로 받는다
    | "CLAIM_CLOSED"
    | "REFUND_ACCOUNT_LOCKED"
) => reject(rules, "orderAction", 409, code, "order-action-rejected")

async function claimAndMove(
  tx: TransactionSql,
  o: Order,
  kind: "cancel" | "return",
  claim: { reason: string; refund: Bank | null },
  now: number
) {
  await tx`update orders set claim_kind = ${kind}, claim_reason = ${claim.reason},
    claim_refund_account = ${claim.refund ? tx.json(claim.refund) : null},
    claim_requested_at = ${new Date(now)}, claim_by = 'dealer' where id = ${o.id}`
  // 요청 기록(1.10.0 · 6-① · 6-② — 요청 전 상태를 남겨 거절 · 거둠이면 여기로 돌아간다 · 다시 요청해도 앞 요청이 남는다)
  await tx`insert into order_claims (order_id, kind, reason, refund_account, requested_at, requested_by, prev_status)
    values (${o.id}, ${kind}, ${claim.reason}, ${claim.refund ? tx.json(claim.refund) : null},
      ${new Date(now)}, 'dealer', ${o.status})`
  await move(
    tx,
    o.id,
    kind === "cancel" ? "cancel_requested" : "return_requested",
    now
  )
}

/** 취소 요청 — 결제 완료 · 출고 준비(A11) · 무통장은 환불 계좌(A12) */
export function requestCancel(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return orderCommand(
    sql,
    rules,
    acc,
    "cancel-request",
    id,
    key,
    body,
    async (tx, o, now) => {
      const c = claimOf(body)
      if (!c) return badClaim(rules)
      if (o.status === "cancel_requested")
        return actionReject(rules, "ALREADY_REQUESTED")
      if (o.status !== "paid" && o.status !== "preparing")
        return actionReject(rules, "NOT_REQUESTABLE")
      if (o.payment.method === "transfer" && !c.refund)
        return actionReject(rules, "REFUND_ACCOUNT_REQUIRED")
      await claimAndMove(tx, o, "cancel", c, now)
      const [after] = await loadOrders(tx, tx`id = ${o.id}`)
      return ok(toOrderDetail(after!, rules, now))
    }
  )
}

/** 반품 요청 — 출고 완료 · 기한 안(A32) · 반품 불가 품목 없음(A42) · 무통장은 환불 계좌 */
export function requestReturn(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return orderCommand(
    sql,
    rules,
    acc,
    "return-request",
    id,
    key,
    body,
    async (tx, o, now) => {
      const c = claimOf(body)
      if (!c) return badClaim(rules)
      if (o.status === "return_requested")
        return actionReject(rules, "ALREADY_REQUESTED")
      if (o.status !== "shipped") return actionReject(rules, "NOT_REQUESTABLE")
      if (now > (returnDeadlineOf(o, rules.returnPeriodDays) ?? 0))
        return actionReject(rules, "RETURN_PERIOD_OVER")
      if (o.lines.some((l) => !l.returnable))
        return actionReject(rules, "NON_RETURNABLE")
      if (o.payment.method === "transfer" && !c.refund)
        return actionReject(rules, "REFUND_ACCOUNT_REQUIRED")
      await claimAndMove(tx, o, "return", c, now)
      const [after] = await loadOrders(tx, tx`id = ${o.id}`)
      return ok(toOrderDetail(after!, rules, now))
    }
  )
}

/** 요청 거두기(1.10.0 · 6-②) — 거래처가 낸 열린 요청만 · 담당자가 처리했거나 열린 요청이 없으면 409 CLAIM_CLOSED · 요청 전 상태로 · 이력 claim_withdrawn */
export function withdrawClaim(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  key: string | null
): Promise<Reply> {
  return orderCommand(
    sql,
    rules,
    acc,
    "claim-withdraw",
    id,
    key,
    null,
    async (tx, o, now) => {
      if (
        (o.status !== "cancel_requested" && o.status !== "return_requested") ||
        o.claim?.requestedBy !== "dealer"
      )
        return actionReject(rules, "CLAIM_CLOSED")
      await closeClaim(tx, o, "withdrawn", null, null, now)
      const [after] = await loadOrders(tx, tx`id = ${o.id}`)
      return ok(toOrderDetail(after!, rules, now))
    }
  )
}

/** 환불 계좌 고치기(1.10.0 · R16) — 결제가 환불 대기인 무통장 주문만(아니면 409 REFUND_ACCOUNT_LOCKED) · 다시 확인 뒤 10분 안에만 · 은행 목록 · 번호 숫자 6자리 이상 */
export async function updateRefundAccount(
  sql: Sql,
  rules: Settings,
  acc: Account,
  token: string | undefined,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  const need = await needReauth(sql, rules, token)
  if (need) return need
  const refund = bankOf(body)
  if (!refund)
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "환불 계좌(은행 · 계좌 번호 · 예금주)를 확인해 주십시오."
    )
  return orderCommand(
    sql,
    rules,
    acc,
    "refund-account",
    id,
    key,
    body,
    async (tx, o, now) => {
      if (
        o.payment.status !== "refund_pending" ||
        o.payment.method !== "transfer"
      )
        return actionReject(rules, "REFUND_ACCOUNT_LOCKED")
      await tx`update orders set claim_refund_account = ${tx.json(refund)} where id = ${o.id}`
      await tx`update order_claims set refund_account = ${tx.json(refund)}
        where id = (select id from order_claims where order_id = ${o.id} order by id desc limit 1)`
      const [after] = await loadOrders(tx, tx`id = ${o.id}`)
      return ok(toOrderDetail(after!, rules, now))
    }
  )
}

/** 재주문 — 지금 가격 · 지금 판매 가능으로 장바구니에(A14). 못 담은 줄은 사유와 함께(모두 못 담아도 200) */
export function reorder(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  key: string | null
): Promise<Reply> {
  return orderCommand(
    sql,
    rules,
    acc,
    "reorder",
    id,
    key,
    null,
    async (tx, o) => {
      const locked = (await loadAccount(tx, acc.id, { lock: true }))!
      const rejected = await addLines(
        tx,
        locked,
        o.lines.map((l) => ({ productId: l.productId, quantity: l.quantity }))
      )
      return ok({ cart: await toCart(tx, rules, locked), rejected })
    }
  )
}

/** 결제 내역(R30) — 주문마다 한 줄 · 최근 것부터(동점은 주문 id 내림차순) */
export async function listPayments(
  sql: Sql,
  rules: Settings,
  acc: Account,
  query: { page?: number; size?: number }
): Promise<Reply> {
  const rows = (await loadOrders(sql, sql`account_id = ${acc.id}`))
    .map((o) => ({
      orderId: o.id,
      orderNumber: o.number,
      method: o.payment.method,
      status: o.payment.status,
      amount: o.totals.total,
      at: o.payment.paidAt ?? o.placedAt,
    }))
    .sort((a, b) => b.at.localeCompare(a.at) || seqDesc(a.orderId, b.orderId))
  return paginate(rules, rows, query, await pageSizeCap(sql))
}

const seqDesc = (a: string, b: string) =>
  Number(/(\d+)$/.exec(b)?.[1] ?? 0) - Number(/(\d+)$/.exec(a)?.[1] ?? 0)

// ── 카드 결제(A39 · 판정 #3 — 토스페이먼츠) ─────────────────────
// 시작: 결제할 수 있으면 결제 창 주소(사용자 웹 /checkout/pay/{id} — 그 화면이 토스 결제창을 연다 · orderId = 주문 번호 · amount = 합계)
// 확인: 결제창이 돌려준 결과 — success면 paymentKey로 토스 승인 → 결제 완료 / 토스가 거절하면 결제 실패(주문은 입금 대기로 남아 다시 결제) /
//   fail · cancel은 PG를 부르지 않는다. 승인은 됐는데 주문 확정이 실패하면 그 결제를 자동 취소한다(A39)
//   paymentKey 없는 success는 검토 모드에서만 「시험 결제」(사용자 웹 목 결제 창 · 판정 표 — PG를 부르지 않음), 일반 실행은 400

/** 카드 결제 시작 */
export function startCardPayment(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  key: string | null
): Promise<Reply> {
  return orderCommand(
    sql,
    rules,
    acc,
    "pay-start",
    id,
    key,
    null,
    async (_tx, o, now) =>
      payable(o, now)
        ? ok({ checkoutUrl: `/checkout/pay/${o.id}`, amount: o.totals.total })
        : reject(rules, "order", 409, "PAYMENT_NOT_ALLOWED", "order-rejected")
  )
}

/** 카드 결제 확인 */
export function confirmCardPayment(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  body: unknown,
  key: string | null,
  reviewMode: boolean
): Promise<Reply> {
  return orderCommand(
    sql,
    rules,
    acc,
    "pay-confirm",
    id,
    key,
    body,
    async (tx, o, now) => {
      const b = (body ?? {}) as {
        result?: unknown
        paymentKey?: unknown
        amount?: unknown
        failReason?: unknown
      }
      if (
        !["success", "fail", "cancel"].includes(b.result as string) ||
        typeof b.amount !== "number"
      )
        return common(
          rules,
          400,
          "BAD_REQUEST",
          "bad-request",
          "결과(result — success · fail · cancel)와 금액(amount)을 보내 주십시오."
        )
      if (!payable(o, now))
        return reject(
          rules,
          "order",
          409,
          "PAYMENT_NOT_ALLOWED",
          "order-rejected"
        )
      if (b.amount !== o.totals.total)
        return reject(rules, "order", 409, "PAYMENT_MISMATCH", "order-rejected")
      const failed = async (reason: string) =>
        tx`update orders set pay_status = 'failed', fail_reason = ${reason} where id = ${o.id}`
      // 결제 창 실패 주소의 message가 그대로 온다 — 200자에서 자른다(합본 R15 · 2,003자 실측)
      if (b.result === "fail")
        await failed(
          typeof b.failReason === "string"
            ? b.failReason.slice(0, FAIL_REASON_MAX)
            : "카드사가 결제를 거절했습니다"
        )
      if (b.result === "success") {
        const paymentKey =
          typeof b.paymentKey === "string" && b.paymentKey ? b.paymentKey : null
        if (!paymentKey && !reviewMode)
          return common(
            rules,
            400,
            "BAD_REQUEST",
            "bad-request",
            "결제 키(paymentKey)가 없어 승인할 수 없습니다. 결제 창에서 다시 결제해 주십시오."
          )
        // 결제 키는 결제사 꼴(영문 · 숫자 · _ · -)만 — 한글 · 빈칸이 든 값은 결제사 요청 머리글(멱등 키)에 실을 수 없어 500이 났다(합본 N06)
        if (paymentKey && !PAYMENT_KEY_RE.test(paymentKey))
          return common(
            rules,
            400,
            "BAD_REQUEST",
            "bad-request",
            "결제 키(paymentKey) 꼴이 맞지 않아 승인할 수 없습니다. 결제 창에서 다시 결제해 주십시오."
          )
        // 카드 영수증 주소(1.10.0 · 단골-15 — 승인 응답의 receipt.url · 시험 결제 · 없으면 null)
        let receipt: string | null = null
        if (paymentKey) {
          const pg = await confirmPayment(paymentKey, o.number, o.totals.total)
          if (pg.ok) receipt = receiptOf(pg.data)
          // 우리 설정 잘못(키 없음 · 틀린 키 — W6 재검토 실측: 틀린 키 401 UNAUTHORIZED_KEY가 카드 거절로 적혀 토스 문구가 거래처 화면에 가고
          // 운영 로그는 WARNING뿐이었다) — 거래처의 거절이 아니다. 오류로 올린다(트랜잭션 되돌림 — 주문 · 결제 그대로 · 운영 로그 ERROR)
          if (!pg.ok && isSetupFault(pg))
            throw new Error(
              `카드 승인 setup — 주문 ${o.id} · ${pg.status} ${pg.code} · ${pg.message}`
            )
          // 결과를 모름(토스에 닿지 못함 · 시간 초과 · 토스 5xx) — 승인됐을 수 있다. 결제 실패로 적으면 화면이 새 결제를 권해 두 번 결제될 수 있으니
          // 오류로 올린다(트랜잭션 되돌림 — 주문 · 결제 그대로 · 재전송 기록 없음). 화면은 같은 결제 키로 다시 확인하고(「다시 시도」), 토스는 같은 멱등 키에 같은 결과를 준다
          if (!pg.ok && (pg.status === 0 || pg.status >= 500))
            throw new Error(
              `카드 승인 결과를 모름 — 주문 ${o.id} · ${pg.status} ${pg.code}`
            )
          if (!pg.ok) {
            logLine("WARNING", `카드 승인 거절 — 주문 ${o.id} · ${pg.code}`)
            await failed(pg.message)
            const [after] = await loadOrders(tx, tx`id = ${o.id}`)
            return ok(toOrderDetail(after!, rules, now))
          }
        }
        try {
          await tx.savepoint(async (sp) => {
            await sp`update orders set pay_status = 'paid', paid_at = ${new Date(now)},
            fail_reason = null, pay_key = ${paymentKey}, receipt_url = ${receipt} where id = ${o.id}`
            await move(sp, o.id, "paid", now)
            await mailOrder(
              sp,
              acc,
              cardPaidMail(o.number, o.totals.total, "approved"),
              now
            )
          })
        } catch (error) {
          // A39 — 승인은 됐는데 주문 확정이 실패: 그 결제를 취소하고(되도록) 실패를 그대로 올린다
          if (paymentKey) {
            const undo = await cancelPayment(
              paymentKey,
              "주문 확정 실패 — 자동 취소",
              `undo-${paymentKey}`
            )
            logLine(
              undo.ok ? "WARNING" : "ERROR",
              `주문 확정 실패로 카드 결제 자동 취소 ${undo.ok ? "됨" : `실패(${undo.code})`} — 주문 ${o.id}`
            )
          }
          throw error
        }
      }
      const [after] = await loadOrders(tx, tx`id = ${o.id}`)
      return ok(toOrderDetail(after!, rules, now))
    }
  )
}
