// 견적함 · 견적 요청 · 견적 내역 · 견적서(계약 「장바구니」의 견적함 · 「견적」) — 사용자 웹 목 lib/mock/quotes.ts와 같은 판정
// 규칙(A8 · Q8 · Q18): 견적 권한이 있는 등급만(A18) · 열린 상품만 · 수량 규칙은 보되 재고는 보지 않는다 · 보내면 견적함을 비운다 ·
//   유효기한이 지난 견적서는 조회 때 expired(저장하지 않음) · 주문 전환은 POST /orders(source=quote — src/shop/orders.ts)
import type { Sql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { kstYymmdd, nowMs, pageSizeCap } from "../clock.ts"
import { remembered } from "../idempotency.ts"
import { type Reply, common, ok, reject } from "../reply.ts"
import { getQuoteBasket, isQty, linesOf } from "./cart.ts"
import {
  type Account,
  type Db,
  type Product,
  loadAccount,
  loadProducts,
} from "./data.ts"
import { paginate } from "./products.ts"
import {
  type OfferRecord,
  QTY_MAX,
  lineSnapshot,
  offerRecords,
  offered,
  priceFor,
  totalsOf,
} from "./rules.ts"

/** 견적 줄 판정 — 열리지 않음 · 판매 중지 → LINE_UNAVAILABLE, 수량 규칙 → QTY_RULE(재고는 보지 않는다 — Q8) */
function quoteLineCode(
  acc: Account,
  p: Product | undefined,
  quantity: number
): "LINE_UNAVAILABLE" | "QTY_RULE" | null {
  if (!p || p.discontinued || !offered(acc, p)) return "LINE_UNAVAILABLE"
  // 담긴 수량과 합쳐 상한을 넘으면 DB integer를 넘을 수 있다(B04)
  if (quantity < p.moq || quantity % p.step || quantity > QTY_MAX)
    return "QTY_RULE"
  return null
}

async function basketItems(db: Db, accountId: string) {
  const rows = await db<{ product_id: string; quantity: number }[]>`
    select product_id, quantity from quote_basket_lines where account_id = ${accountId} order by seq`
  return rows.map((r) => ({ productId: r.product_id, quantity: r.quantity }))
}

const productsOf = async (db: Db, ids: string[]) =>
  new Map((await loadProducts(db, ids)).map((p) => [p.id, p]))

/** 견적함에 담기 — 권한 없음이면 409 QUOTE_NOT_ALLOWED. 한 줄이라도 걸리면 아무것도 담지 않는다 */
export async function addQuoteBasketLines(
  sql: Sql,
  rules: Settings,
  acc: Account,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `basket-add:${acc.id}`,
    key,
    body,
    async (tx) => {
      const lines = linesOf(body)
      if (!lines)
        return common(
          rules,
          400,
          "BAD_REQUEST",
          "bad-request",
          "담을 줄(lines — 1-50줄 · 상품 id · 수량 1 이상)을 보내 주십시오."
        )
      const me = (await loadAccount(tx, acc.id, { lock: true }))!
      if (!me.permissions.quote)
        return reject(
          rules,
          "quote",
          409,
          "QUOTE_NOT_ALLOWED",
          "quote-rejected"
        )
      const basket = await basketItems(tx, me.id)
      const merged = lines.map((l) => ({
        ...l,
        quantity:
          (basket.find((b) => b.productId === l.productId)?.quantity ?? 0) +
          l.quantity,
      }))
      const products = await productsOf(
        tx,
        merged.map((l) => l.productId)
      )
      const codes = merged.map((l) =>
        quoteLineCode(me, products.get(l.productId), l.quantity)
      )
      const code = codes.includes("LINE_UNAVAILABLE")
        ? "LINE_UNAVAILABLE"
        : codes.includes("QTY_RULE")
          ? "QTY_RULE"
          : null
      if (code) return reject(rules, "quote", 409, code, "quote-rejected")
      for (const l of merged)
        if (basket.some((b) => b.productId === l.productId))
          await tx`update quote_basket_lines set quantity = ${l.quantity}
          where account_id = ${me.id} and product_id = ${l.productId}`
        else
          await tx`insert into quote_basket_lines (account_id, product_id, quantity)
          values (${me.id}, ${l.productId}, ${l.quantity})`
      return getQuoteBasket(tx, me)
    }
  )
}

/** 견적함 수량 바꾸기(v0.5) — 수량 규칙만 본다(재고는 보지 않는다 — Q8). 없는 줄은 404 */
export async function setQuoteBasketQuantity(
  sql: Sql,
  rules: Settings,
  acc: Account,
  productId: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `basket-qty:${acc.id}:${productId}`,
    key,
    body,
    async (tx) => {
      const quantity = (body as { quantity?: unknown } | undefined)?.quantity
      if (!isQty(quantity))
        return common(
          rules,
          400,
          "BAD_REQUEST",
          "bad-request",
          "수량(quantity — 1 이상 정수)을 보내 주십시오."
        )
      const me = (await loadAccount(tx, acc.id, { lock: true }))!
      if (!me.permissions.quote)
        return reject(
          rules,
          "quote",
          409,
          "QUOTE_NOT_ALLOWED",
          "quote-rejected"
        )
      const item = (await basketItems(tx, me.id)).find(
        (b) => b.productId === productId
      )
      if (!item)
        return common(
          rules,
          404,
          "NOT_FOUND",
          "not-found",
          "견적함에 없는 상품입니다. 견적함을 새로고침해 주십시오."
        )
      const [p] = await loadProducts(tx, [productId])
      const code = quoteLineCode(me, p, quantity)
      if (code) return reject(rules, "quote", 409, code, "quote-rejected")
      await tx`update quote_basket_lines set quantity = ${quantity}
        where account_id = ${me.id} and product_id = ${productId}`
      return getQuoteBasket(tx, me)
    }
  )
}

// ── 견적 ───────────────────────────────────────────────────

type QuoteRow = {
  id: string
  number: string
  account_id: string
  status: "requested" | "offered" | "converted" | "rejected" | "withdrawn"
  requested_at: Date
  memo: string | null
  valid_until: Date | null
  order_id: string | null
  /** 견적서를 보낸 이력(차수 — 1.10.0 왕복-16) */
  offers: OfferRecord[]
  reject_reason: string | null
  reply: string | null
  /** 이 견적이 다시 요청한 원래 견적(1.11.0 · 가) */
  previous_quote_id: string | null
}
/** 견적 줄 — 품번 · 품명 · 규격 · 포장은 요청 때 사본(1.12.0 · 가) */
export type QuoteLineRow = {
  productId: string
  sku: string
  name: string
  spec: string
  pack: { per: number; unit: string }
  quantity: number
  quotedPackPrice: number | null
}
type Quote = QuoteRow & { lines: QuoteLineRow[] }

/** 견적 줄 읽기(거래처 · 어드민 같이) — 상품 줄과 잇지 않는다(상품이 없어도 줄이 남는다 · 1.12.0) */
export async function loadQuoteLines(
  db: Db,
  quoteIds: string[]
): Promise<Map<string, QuoteLineRow[]>> {
  const rows = await db<
    {
      quote_id: string
      product_id: string
      sku: string
      name: string
      spec: string
      pack_per: number
      pack_unit: string
      quantity: number
      quoted_pack_price: number | null
    }[]
  >`select quote_id, product_id, sku, name, spec, pack_per, pack_unit, quantity, quoted_pack_price
    from quote_lines where quote_id = any(${quoteIds}) order by quote_id, line_no`
  const out = new Map<string, QuoteLineRow[]>()
  for (const l of rows)
    out.set(l.quote_id, [
      ...(out.get(l.quote_id) ?? []),
      {
        productId: l.product_id,
        sku: l.sku,
        name: l.name,
        spec: l.spec,
        pack: { per: l.pack_per, unit: l.pack_unit },
        quantity: l.quantity,
        quotedPackPrice: l.quoted_pack_price,
      },
    ])
  return out
}

/** 견적 상태 — 기한 지남(expired)은 조회 때 계산(A8) */
export const quoteStatusOf = (
  q: Pick<QuoteRow, "status" | "valid_until">,
  now: number
) =>
  q.status === "offered" && q.valid_until && q.valid_until.getTime() < now
    ? ("expired" as const)
    : q.status

export async function loadQuotes(
  db: Db,
  accountId: string,
  id?: string
): Promise<Quote[]> {
  const rows = await db<QuoteRow[]>`
    select * from quotes where account_id = ${accountId} ${id ? db`and id = ${id}` : db``}
    order by requested_at desc, length(id) desc, id desc`
  if (!rows.length) return []
  const lines = await loadQuoteLines(
    db,
    rows.map((r) => r.id)
  )
  return rows.map((q) => ({ ...q, lines: lines.get(q.id) ?? [] }))
}

function toQuoteSummary(q: Quote, now: number, rules: Settings) {
  const priced = q.lines.every((l) => l.quotedPackPrice != null)
  // 차수 · 앞 판 합계(1.10.0 왕복-16 — 견적서를 다시 받으면 거래처가 바뀐 것을 안다)
  const offers = q.offers ?? []
  const prev = offers.length >= 2 ? offers[offers.length - 2]! : null
  const qty = new Map(q.lines.map((l) => [l.productId, l.quantity]))
  return {
    id: q.id,
    number: q.number,
    status: quoteStatusOf(q, now),
    requestedAt: q.requested_at.toISOString(),
    lineCount: q.lines.length,
    // 요청 때 사본(1.12.0 · 가)
    firstLineName: q.lines[0]?.name ?? "",
    validUntil: q.valid_until ? q.valid_until.toISOString() : null,
    revision: offers.length,
    offeredAt: offers.at(-1)?.sentAt ?? null,
    previousTotal: prev
      ? totalsOf(
          prev.lines.map((l) => ({
            packPrice: l.quotedPackPrice,
            quantity: qty.get(l.productId) ?? 0,
          })),
          rules.vatRate
        ).total
      : null,
    total: priced
      ? totalsOf(
          q.lines.map((l) => ({
            packPrice: l.quotedPackPrice!,
            quantity: l.quantity,
          })),
          rules.vatRate
        ).total
      : null,
  }
}

/** 지금 이 수량으로 주문할 수 있는가(v0.6) — 끝난 견적은 늘 none · 상품이 없으면 unavailable(1.12.0) */
function quoteNoticeOf(
  acc: Account,
  status: string,
  p: Product | undefined,
  quantity: number
) {
  if (
    status === "converted" ||
    status === "expired" ||
    status === "rejected" ||
    status === "withdrawn"
  )
    return "none" as const
  if (!p || p.discontinued || !offered(acc, p)) return "unavailable" as const
  if (quantity > p.stockQty) return "stock_short" as const
  return "none" as const
}

/** 다시 요청으로 이어진 견적(1.11.0 · 가 — QuoteRef) */
type QuoteRef = { id: string; number: string; status: string }
type QuoteLinks = { previous: QuoteRef | null; next: QuoteRef | null }

/** 이 견적의 원래 견적 · 다시 요청한 새 견적 */
async function linksOf(
  db: Db,
  q: Pick<QuoteRow, "id" | "previous_quote_id">,
  now: number
): Promise<QuoteLinks> {
  const rows = await db<
    Pick<
      QuoteRow,
      "id" | "number" | "status" | "valid_until" | "previous_quote_id"
    >[]
  >`select id, number, status, valid_until, previous_quote_id from quotes
    where id = ${q.previous_quote_id ?? ""} or previous_quote_id = ${q.id}`
  const ref = (r: (typeof rows)[number] | undefined): QuoteRef | null =>
    r ? { id: r.id, number: r.number, status: quoteStatusOf(r, now) } : null
  return {
    previous: ref(rows.find((r) => r.id === q.previous_quote_id)),
    next: ref(rows.find((r) => r.previous_quote_id === q.id)),
  }
}

/** 다시 요청할 수 있는 상태(1.11.0 · 가) — 거절 · 거둠 · 기한 지남 */
const ENDED = ["rejected", "withdrawn", "expired"]

export function toQuoteDetail(
  acc: Account,
  q: Quote,
  products: Map<string, Product>,
  now: number,
  rules: Settings,
  links: QuoteLinks
) {
  const status = quoteStatusOf(q, now)
  const priced = q.lines.every((l) => l.quotedPackPrice != null)
  // 품목 글은 요청 때 사본 · 지금 가격 · 알림은 지금 상품(1.12.0 · 가 — 상품이 없어도 줄은 남는다)
  const lines = q.lines.map((l) => {
    const p = products.get(l.productId)
    return {
      productId: l.productId,
      sku: l.sku,
      name: l.name,
      spec: l.spec,
      pack: { per: l.pack.per, unit: l.pack.unit },
      quantity: l.quantity,
      quotedPackPrice: l.quotedPackPrice,
      currentPrice: p && offered(acc, p) ? priceFor(acc, p) : null,
      notice: quoteNoticeOf(acc, status, p, l.quantity),
    }
  })
  return {
    ...toQuoteSummary(q, now, rules),
    lines,
    memo: q.memo,
    totals: priced
      ? totalsOf(
          q.lines.map((l) => ({
            packPrice: l.quotedPackPrice!,
            quantity: l.quantity,
          })),
          rules.vatRate
        )
      : null,
    orderId: q.order_id,
    canConvert: status === "offered" && lines.every((l) => l.notice === "none"),
    // 담당자 답 · 거절 사유(1.10.0 · 9-② · 9-①)
    reply: q.reply,
    rejectReason: q.status === "rejected" ? q.reject_reason : null,
    // 같은 품목으로 다시 요청(1.11.0 · 가 — 품목 판정은 보내야 안다)
    canRequote: ENDED.includes(status) && !links.next && acc.permissions.quote,
    previousQuote: links.previous,
    nextQuote: links.next,
    // 견적서 차수 기록(1.11.0 · 나 — 보낸 관리자는 주지 않는다)
    offers: offerRecords(
      q.offers ?? [],
      new Map(q.lines.map((l) => [l.productId, l.quantity])),
      q.reply,
      rules.vatRate
    ).map((o) => ({
      no: o.no,
      sentAt: o.sentAt,
      validUntil: o.validUntil,
      total: o.total,
      reply: o.reply,
      lines: o.lines,
    })),
  }
}

const QUOTE_STATUSES = [
  "requested",
  "offered",
  "converted",
  "expired",
  "rejected",
  "withdrawn",
]

export async function listQuotes(
  sql: Sql,
  rules: Settings,
  acc: Account,
  query: { status?: string; page?: number; size?: number }
): Promise<Reply> {
  if (query.status !== undefined && !QUOTE_STATUSES.includes(query.status))
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-query",
      "상태(status) 값을 확인해 주십시오."
    )
  const now = await nowMs(sql)
  const quotes = (await loadQuotes(sql, acc.id)).filter(
    (q) => !query.status || quoteStatusOf(q, now) === query.status
  )
  return paginate(
    rules,
    quotes.map((q) => toQuoteSummary(q, now, rules)),
    query,
    await pageSizeCap(sql)
  )
}

export async function getQuote(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string
): Promise<Reply> {
  const [q] = await loadQuotes(sql, acc.id, id)
  if (!q)
    return common(
      rules,
      404,
      "NOT_FOUND",
      "not-found",
      "견적을 찾을 수 없습니다. 견적 내역에서 다시 찾아 주십시오."
    )
  const products = await productsOf(
    sql,
    q.lines.map((l) => l.productId)
  )
  const now = await nowMs(sql)
  return ok(
    toQuoteDetail(acc, q, products, now, rules, await linksOf(sql, q, now))
  )
}

/** 견적 요청 거두기(1.10.0 · 9-③) — 요청됨만(견적서를 받은 뒤에는 거두지 않는다) · 아니면 409 QUOTE_CLOSED */
export async function withdrawQuote(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `quote-withdraw:${id}`,
    key,
    null,
    async (tx) => {
      const [q] = await tx<{ id: string; status: string }[]>`
      select id, status from quotes where id = ${id} and account_id = ${acc.id} for update`
      if (!q)
        return common(
          rules,
          404,
          "NOT_FOUND",
          "not-found",
          "견적을 찾을 수 없습니다. 견적 내역에서 다시 열어 주십시오."
        )
      if (q.status !== "requested")
        return reject(rules, "quote", 409, "QUOTE_CLOSED", "quote-rejected")
      await tx`update quotes set status = 'withdrawn' where id = ${id}`
      const [after] = await loadQuotes(tx, acc.id, id)
      const products = await productsOf(
        tx,
        after!.lines.map((l) => l.productId)
      )
      const now = await nowMs(tx)
      return ok(
        toQuoteDetail(
          acc,
          after!,
          products,
          now,
          rules,
          await linksOf(tx, after!, now)
        )
      )
    }
  )
}

/** 견적 요청 — 견적함의 품목 · 수량 + 메모(A8). 보내면 견적함을 비운다 */
export async function requestQuote(
  sql: Sql,
  rules: Settings,
  acc: Account,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(sql, rules, `quote:${acc.id}`, key, body, async (tx) => {
    const memo = (body as { memo?: unknown } | undefined)?.memo
    if (!(memo == null || (typeof memo === "string" && memo.length <= 500)))
      return common(
        rules,
        400,
        "BAD_REQUEST",
        "bad-request",
        "메모(memo)는 500자까지입니다."
      )
    const me = (await loadAccount(tx, acc.id, { lock: true }))!
    if (!me.permissions.quote)
      return reject(rules, "quote", 409, "QUOTE_NOT_ALLOWED", "quote-rejected")
    const basket = await basketItems(tx, me.id)
    if (!basket.length)
      return reject(rules, "quote", 409, "BASKET_EMPTY", "quote-rejected")
    const products = await productsOf(
      tx,
      basket.map((b) => b.productId)
    )
    const codes = basket.map((b) =>
      quoteLineCode(me, products.get(b.productId), b.quantity)
    )
    if (codes.includes("LINE_UNAVAILABLE"))
      return reject(rules, "quote", 409, "LINE_UNAVAILABLE", "quote-rejected")
    if (codes.includes("QTY_RULE"))
      return reject(rules, "quote", 409, "QTY_RULE", "quote-rejected")
    const now = await nowMs(tx)
    const [seq] = await tx<
      { n: string }[]
    >`select nextval('quote_seq')::text as n`
    const n = seq!.n
    const id = `qt-${n}`
    await tx`insert into quotes ${tx({
      id,
      number: `Q${kstYymmdd(now)}-${n.padStart(3, "0")}`,
      account_id: me.id,
      status: "requested",
      requested_at: new Date(now),
      memo: typeof memo === "string" && memo.trim() ? memo.trim() : null,
      valid_until: null,
      order_id: null,
    })}`
    await tx`insert into quote_lines ${tx(
      basket.map((b, i) => ({
        quote_id: id,
        line_no: i + 1,
        product_id: b.productId,
        // 요청 때 사본(1.12.0 · 가) — 줄 판정을 지났으니 상품이 있다
        ...lineSnapshot(products.get(b.productId)!),
        quantity: b.quantity,
        quoted_pack_price: null,
      }))
    )}`
    await tx`delete from quote_basket_lines where account_id = ${me.id}`
    const [q] = await loadQuotes(tx, me.id, id)
    return ok(
      toQuoteDetail(me, q!, products, now, rules, await linksOf(tx, q!, now)),
      201
    )
  })
}

/** 같은 품목으로 다시 요청(1.11.0 · 가 — requoteQuote). 거절 · 거둠 · 기한 지난 견적의 품목 · 수량 그대로 새 견적 · 견적함은 그대로.
 *  거절 차례: 404 → NOT_REQUOTABLE(+nextQuoteId) → QUOTE_NOT_ALLOWED → LINE_UNAVAILABLE → QTY_RULE(한 줄이라도 걸리면 통째로).
 *  견적 하나에 한 번 — 원래 견적 줄을 잠근 뒤 확인하고 DB 부분 고유 색인(quotes_one_requote)이 마지막으로 지킨다 */
export async function requoteQuote(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `requote:${acc.id}:${id}`,
    key,
    body,
    async (tx) => {
      const memo = (body as { memo?: unknown } | undefined)?.memo
      if (!(memo == null || (typeof memo === "string" && memo.length <= 500)))
        return common(
          rules,
          400,
          "BAD_REQUEST",
          "bad-request",
          "메모(memo)는 500자까지입니다."
        )
      const me = (await loadAccount(tx, acc.id, { lock: true }))!
      // 정지와 같은 순간에 들어온 요청(1.10.0 — 계정 줄을 잠근 뒤 다시 본다)
      if (me.status === "suspended")
        return common(rules, 403, "ACCOUNT_SUSPENDED", "account-suspended")
      const [old] = await tx<
        Pick<QuoteRow, "id" | "status" | "valid_until" | "previous_quote_id">[]
      >`select id, status, valid_until, previous_quote_id from quotes
        where id = ${id} and account_id = ${me.id} for update`
      if (!old)
        return common(
          rules,
          404,
          "NOT_FOUND",
          "not-found",
          "견적을 찾을 수 없습니다. 견적 내역에서 다시 찾아 주십시오."
        )
      const now = await nowMs(tx)
      const { next } = await linksOf(tx, old, now)
      if (!ENDED.includes(quoteStatusOf(old, now)) || next)
        return reject(
          rules,
          "requote",
          409,
          "NOT_REQUOTABLE",
          "quote-rejected",
          next ? { nextQuoteId: next.id } : undefined
        )
      if (!me.permissions.quote)
        return reject(
          rules,
          "requote",
          409,
          "QUOTE_NOT_ALLOWED",
          "quote-rejected"
        )
      const lines = await tx<{ product_id: string; quantity: number }[]>`
        select product_id, quantity from quote_lines where quote_id = ${id}
        order by line_no for update`
      const products = await productsOf(
        tx,
        lines.map((l) => l.product_id)
      )
      const codes = lines.map((l) =>
        quoteLineCode(me, products.get(l.product_id), l.quantity)
      )
      if (codes.includes("LINE_UNAVAILABLE"))
        return reject(
          rules,
          "requote",
          409,
          "LINE_UNAVAILABLE",
          "quote-rejected"
        )
      if (codes.includes("QTY_RULE"))
        return reject(rules, "requote", 409, "QTY_RULE", "quote-rejected")
      const [seq] = await tx<
        { n: string }[]
      >`select nextval('quote_seq')::text as n`
      const n = seq!.n
      const newId = `qt-${n}`
      await tx`insert into quotes ${tx({
        id: newId,
        number: `Q${kstYymmdd(now)}-${n.padStart(3, "0")}`,
        account_id: me.id,
        status: "requested",
        requested_at: new Date(now),
        memo: typeof memo === "string" && memo.trim() ? memo.trim() : null,
        valid_until: null,
        order_id: null,
        previous_quote_id: id,
      })}`
      await tx`insert into quote_lines ${tx(
        lines.map((l, i) => ({
          quote_id: newId,
          line_no: i + 1,
          product_id: l.product_id,
          // 다시 요청도 새 요청 — 지금 상품 값으로 사본(옛 견적의 사본을 물려받지 않는다 · 1.12.0)
          ...lineSnapshot(products.get(l.product_id)!),
          quantity: l.quantity,
          quoted_pack_price: null,
        }))
      )}`
      const [q] = await loadQuotes(tx, me.id, newId)
      return ok(
        toQuoteDetail(me, q!, products, now, rules, await linksOf(tx, q!, now)),
        201
      )
    }
  )
}
