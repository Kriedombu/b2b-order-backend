// 어드민 거래 — 견적(M06) · 주문(M07) · 결제 · 입금(M08). 어드민 레포의 목(lib/mock/trade.ts)과 같은 판정 · 문구 · 감사 기록
// 담당자 동작은 사용자 웹 시험 약속(src/shop/review.ts)과 같은 칸을 바꾼다(어드민 화면 정리 §4) · 더한 것: 화면이 본 상태 from → 409 STATUS_CHANGED(MA29) ·
//   되돌리기 둘(MA24 — 입금 확인 되돌리기는 최고 관리자만) · 송장 고치기 · 관리자 메모
// 거래처 메일(A16)은 백엔드가 쌓는다(어드민 목은 「백엔드 몫」이라 보내지 않았다 — 시험 약속과 같은 글) · 카드 취소 완료는 PG 취소(A5 — 거절이면 그대로 · AD-03 전)
// 「지금」은 한 곳(src/clock.ts — 검토 모드면 시험 시계)
import { noticeTo, sendMail } from "../shop/mail.ts"
import { note, paymentInfoOf, closeClaim, mailOrder } from "../shop/orders.ts"
import { matches } from "../search.ts"
import type { Sql, TransactionSql } from "postgres"

import type { OrderStatus, Settings } from "../contract-types.ts"
import { endOfKstDay, nowMs } from "../clock.ts"
import { Unremembered, remembered } from "../idempotency.ts"
import type { Reply } from "../reply.ts"
import { CARRIERS } from "../seed.ts"
import {
  type Account,
  type Db,
  type Order,
  loadAccount,
  loadAccounts,
  loadOrders,
  loadProducts,
} from "../shop/data.ts"
import {
  type QuoteLineRow,
  loadQuoteLines,
  quoteStatusOf,
} from "../shop/quotes.ts"
import {
  type OfferRecord,
  isBank,
  MONEY_MAX,
  offerRecords,
  offered,
  priceFor,
  refundAccountView,
  totalsOf,
} from "../shop/rules.ts"
import {
  type BizState,
  LONG_COMPANY,
  failure,
  formatDate,
  formatWon,
  josa,
} from "./biz.ts"
import {
  type FieldError,
  badRequest,
  can,
  forbidden,
  invalid,
  keyReused,
  pageOf,
  paging,
  problem,
  record,
} from "./http.ts"
import { loadConfig } from "../config.ts"
import { logLine } from "../log.ts"
import {
  PgCancelError,
  type PgLookup,
  lookupByOrderId,
  pgReady,
  pgStatusName,
} from "../pg.ts"
import { reportError } from "../sentry.ts"
import * as staff from "../staff.ts"
import { type AdminRow, actorOf } from "./platform.ts"
import { claimRejectedMail, quoteRejectedMail } from "../mail-copy.ts"

const LONG_NAME =
  "아주긴이름의친환경재생지크라프트택배박스특대형이중골판지보강형시험용상품"
const kstDate = (iso: string) =>
  new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 10)
const ORDER_STATUS_LABEL: Record<string, string> = {
  awaiting_payment: "입금 대기",
  paid: "결제 완료",
  preparing: "출고 준비",
  shipped: "출고 완료",
  canceled: "취소",
  auto_canceled: "자동 취소",
  cancel_requested: "취소 요청",
  return_requested: "반품 요청",
  returned: "반품 완료",
}
/** 주문 상태 이름 — 대기는 결제 수단으로(판단 가 · 어드민 lib/b2b orderStatusLabel과 같다): 무통장 「입금 대기」 · 카드 「결제 대기」 */
const statusName = (status: string, method: string) =>
  status === "awaiting_payment" && method === "card"
    ? "결제 대기"
    : (ORDER_STATUS_LABEL[status] ?? status)
const PAYMENT_STATUS_LABEL: Record<string, string> = {
  pending: "결제 대기",
  paid: "결제 완료",
  failed: "결제 실패",
  canceled: "결제 취소",
  refund_pending: "환불 대기",
  refunded: "환불 완료",
}
const ORDER_STATUSES = Object.keys(ORDER_STATUS_LABEL)
const PAYMENT_STATUSES = Object.keys(PAYMENT_STATUS_LABEL)
const CARRIER_NAMES = Object.keys(CARRIERS)
const TRACKING_PATTERN = /^[0-9-]{8,20}$/
const STAFF_MEMO_MAX = 500
const QUOTE_VALID_DAYS_DEFAULT = 30
/** 견적 유효기한 상한 — 1년(합본 R12 · 어드민 화면 UNTIL_MAX_DAYS와 같은 값 · 9999-12-31이 그대로 들어갔다) */
const QUOTE_VALID_MAX_MS = 366 * 86_400_000

const accountsById = (db: Db): Promise<Map<string, Account>> => loadAccounts(db)
const productsById = async (db: Db) =>
  new Map((await loadProducts(db)).map((p) => [p.id, p]))

// ── 견적(M06) ──────────────────────────────────────────────

type QuoteRow = {
  id: string
  number: string
  account_id: string
  status: "requested" | "offered" | "converted" | "rejected" | "withdrawn"
  requested_at: Date
  memo: string | null
  valid_until: Date | null
  order_id: string | null
  reject_reason: string | null
  reply: string | null
  converted_at: Date | null
  offers: OfferRecord[]
  /** 거래처가 다시 요청한 원래 견적(1.11.0 · 가) */
  previous_quote_id: string | null
}
type Quote = QuoteRow & { lines: QuoteLineRow[] }

async function loadAllQuotes(
  db: Db,
  id?: string,
  lock = false
): Promise<Quote[]> {
  const rows = await db<
    QuoteRow[]
  >`select * from quotes ${id ? db`where id = ${id}` : db``}
    order by requested_at, length(id), id ${lock ? db`for update` : db``}`
  if (!rows.length) return []
  // 줄은 요청 때 사본(1.12.0 · 가 — 거래처 견적과 같은 읽기)
  const lines = await loadQuoteLines(
    db,
    rows.map((r) => r.id)
  )
  return rows.map((q) => ({ ...q, lines: lines.get(q.id) ?? [] }))
}

const quoteTotals = (q: Quote, vatRate: number) =>
  q.lines.every((l) => l.quotedPackPrice != null)
    ? totalsOf(
        q.lines.map((l) => ({
          packPrice: l.quotedPackPrice!,
          quantity: l.quantity,
        })),
        vatRate
      )
    : null

function quoteSummaryOf(
  q: Quote,
  accounts: Map<string, Account>,
  rules: Settings,
  now: number
) {
  return {
    id: q.id,
    number: q.number,
    status: quoteStatusOf(q, now),
    requestedAt: q.requested_at.toISOString(),
    accountId: q.account_id,
    companyName: accounts.get(q.account_id)?.company.name ?? "",
    lineCount: q.lines.length,
    // 요청 때 사본(1.12.0 · 가)
    firstLineName: q.lines[0]?.name ?? "",
    validUntil: q.valid_until ? q.valid_until.toISOString() : null,
    total: quoteTotals(q, rules.vatRate)?.total ?? null,
    orderId: q.order_id,
    // 전환 시각(1.10.0 · 마-06)
    convertedAt: q.converted_at?.toISOString() ?? null,
  }
}

async function quoteDetailOf(db: Db, q: Quote, rules: Settings, now: number) {
  const accounts = await accountsById(db)
  const products = await productsById(db)
  const a = accounts.get(q.account_id)!
  const [g] = await db<{ grade_id: string | null; name: string | null }[]>`
    select a.grade_id, g.name from accounts a left join grades g on g.id = a.grade_id where a.id = ${a.id}`
  const [o] = q.order_id ? await loadOrders(db, db`id = ${q.order_id}`) : []
  // 다시 요청으로 이어진 견적(1.11.0 · 가 — 원래 견적의 거절 사유까지)
  const rel = await db<
    Pick<
      QuoteRow,
      | "id"
      | "number"
      | "status"
      | "valid_until"
      | "previous_quote_id"
      | "reject_reason"
    >[]
  >`select id, number, status, valid_until, previous_quote_id, reject_reason from quotes
    where id = ${q.previous_quote_id ?? ""} or previous_quote_id = ${q.id}`
  const prev = rel.find((r) => r.id === q.previous_quote_id)
  const next = rel.find((r) => r.previous_quote_id === q.id)
  return {
    ...quoteSummaryOf(q, accounts, rules, now),
    previousQuote: prev
      ? {
          id: prev.id,
          number: prev.number,
          status: quoteStatusOf(prev, now),
          rejectReason: prev.status === "rejected" ? prev.reject_reason : null,
        }
      : null,
    nextQuote: next
      ? { id: next.id, number: next.number, status: quoteStatusOf(next, now) }
      : null,
    // 품목 글은 요청 때 사본 · 지금 가격 · 판매 중지 · 재고는 지금 상품(1.12.0 · 가 — 상품이 없으면 팔 수 없음으로 · 줄은 남는다)
    lines: q.lines.map((l) => {
      const p = products.get(l.productId)
      const pr = p && offered(a, p) ? priceFor(a, p) : null
      const source = a.contractPrices.has(l.productId)
        ? "contract"
        : a.discountRate > 0
          ? "discount"
          : "list"
      return {
        productId: l.productId,
        sku: l.sku,
        name: l.name,
        spec: l.spec,
        pack: { per: l.pack.per, unit: l.pack.unit },
        quantity: l.quantity,
        quotedPackPrice: l.quotedPackPrice,
        current: pr && { packPrice: pr.packPrice, source },
        discontinued: p ? p.discontinued : true,
        stockQty: p ? p.stockQty : 0,
      }
    }),
    memo: q.memo,
    // 담당자 답 · 거절 사유(1.10.0 · 9-② · 9-①)
    reply: q.reply,
    rejectReason: q.status === "rejected" ? q.reject_reason : null,
    totals: quoteTotals(q, rules.vatRate),
    gradeName: g?.name ?? g?.grade_id ?? "",
    defaultValidUntil: new Date(
      endOfKstDay(now, rules.quoteValidDays ?? QUOTE_VALID_DAYS_DEFAULT)
    ).toISOString(),
    order: o
      ? { id: o.id, number: o.number, status: o.status, placedAt: o.placedAt }
      : null,
    offers: offerRecords(
      q.offers,
      new Map(q.lines.map((l) => [l.productId, l.quantity])),
      q.reply,
      rules.vatRate
    ),
  }
}

const quoteNotFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "견적을 찾을 수 없습니다",
    `${id} 견적이 없습니다. 주소가 틀렸을 수 있습니다. 목록에서 다시 찾아 주십시오.`
  )
const QUOTE_ORDER: Record<string, number> = {
  requested: 0,
  offered: 1,
  expired: 1,
  converted: 1,
  rejected: 1,
  withdrawn: 1,
}

export async function listQuotes(
  sql: Sql,
  rules: Settings,
  query: {
    q?: string
    status?: string
    sort?: string
    page?: number
    size?: number
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, status, sort = "todo" } = query
  if (
    status !== undefined &&
    ![
      "requested",
      "offered",
      "converted",
      "expired",
      "rejected",
      "withdrawn",
    ].includes(status)
  )
    return badRequest(
      "상태(status)는 requested · offered · converted · expired · rejected · withdrawn 가운데 하나입니다."
    )
  if (!["todo", "requestedAt", "-requestedAt"].includes(sort))
    return badRequest(
      "정렬(sort)은 todo · requestedAt · -requestedAt 가운데 하나입니다."
    )
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 80)
  const now = await nowMs(sql)
  const accounts = await accountsById(sql)
  let rows = (await loadAllQuotes(sql)).map((x) =>
    quoteSummaryOf(x, accounts, rules, now)
  )
  if (st === "none" || st === "empty") rows = []
  if (st === "many") {
    const base = rows
    rows = Array.from({ length: 60 }, (_, i) => ({
      ...base[i % base.length]!,
      id: `qz-${i + 1}`,
      number: `Q000000-${String(i + 1).padStart(3, "0")}`,
      requestedAt: new Date(Date.now() - i * 3_600_000).toISOString(),
    }))
  }
  if (st === "long")
    rows = rows.map((r, i) =>
      i % 2 === 0
        ? { ...r, companyName: LONG_COMPANY, firstLineName: LONG_NAME }
        : r
    )
  if (q) rows = rows.filter((r) => matches(q, r.number, r.companyName))
  if (status) rows = rows.filter((r) => r.status === status)
  const at = (r: { requestedAt: string }) => Date.parse(r.requestedAt)
  rows.sort((a, b) =>
    sort === "requestedAt"
      ? at(a) - at(b)
      : sort === "-requestedAt"
        ? at(b) - at(a)
        : (QUOTE_ORDER[a.status] ?? 1) - (QUOTE_ORDER[b.status] ?? 1) ||
          (a.status === "requested" ? at(a) - at(b) : at(b) - at(a))
  )
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getQuote(
  sql: Sql,
  rules: Settings,
  id: string,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const [q] = await loadAllQuotes(sql, id)
  if (!q) return quoteNotFound(id)
  const d = await quoteDetailOf(sql, q, rules, await nowMs(sql))
  return {
    status: 200,
    body:
      st === "long"
        ? {
            ...d,
            companyName: LONG_COMPANY,
            memo: "아주 긴 요청 메모가 화면을 깨지 않는지 보는 글입니다. ".repeat(
              10
            ),
            lines: d.lines.map((l) => ({ ...l, name: LONG_NAME })),
          }
        : d,
  }
}

/** POST /admin/quotes/{id}/offer — 200 · 400 · 404 · 409 QUOTE_ALREADY_CONVERTED · 422 */
/** 끝난 견적(거절 · 거둠)이라 더 할 수 없음 — 409 QUOTE_CLOSED(1.10.0) */
const quoteClosed = (q: { status: string }) =>
  problem(
    409,
    "QUOTE_CLOSED",
    "이미 끝난 견적입니다",
    q.status === "withdrawn"
      ? "거래처가 견적 요청을 거뒀습니다. 목록을 새로고침해 주십시오."
      : "이미 거절한 견적입니다. 목록을 새로고침해 주십시오.",
    { quoteStatus: q.status }
  )

/** 거래처가 같은 품목으로 다시 요청한 견적(1.11.0 · 가) — 보내기 · 거절 409 QUOTE_CLOSED(같은 품목 견적 두 건이 살아 있지 않게) */
async function requotedClosed(
  tx: Db,
  q: Pick<QuoteRow, "id" | "status" | "valid_until">
) {
  const [nx] = await tx<
    { number: string }[]
  >`select number from quotes where previous_quote_id = ${q.id}`
  return nx
    ? problem(
        409,
        "QUOTE_CLOSED",
        "이미 끝난 견적입니다",
        `거래처가 같은 품목으로 다시 요청했습니다. 새 견적 ${nx.number}에서 처리하십시오.`,
        { quoteStatus: quoteStatusOf(q, await nowMs(tx)) }
      )
    : null
}

/** POST /admin/quotes/{id}/reject — 견적 거절(1.10.0 · 9-①) · 요청됨 · 견적서 보냄(기한 지남 포함)만 · 사유 2-200자 · 거래처 메일 · 감사 quote.reject */
export async function rejectQuote(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const raw = (body as { reason?: unknown } | null)?.reason
  if (typeof raw !== "string")
    return badRequest("거절 사유(reason)를 글로 보내 주십시오.")
  const reason = raw.trim()
  if (reason.length < 2 || reason.length > 200)
    return invalid([
      {
        field: "reason",
        message:
          "거절 사유를 2자 이상 200자 이하로 넣어 주십시오. 거래처가 견적 상세에서 그대로 읽습니다.",
      },
    ])
  return remembered(
    sql,
    rules,
    `quote-reject:${id}:${me.id}`,
    key,
    { reason },
    async (tx) => {
      const [q] = await loadAllQuotes(tx, id, true)
      if (!q) return quoteNotFound(id)
      if (q.status === "converted")
        return problem(
          409,
          "QUOTE_ALREADY_CONVERTED",
          "이미 주문으로 전환된 견적입니다",
          "거래처가 이 견적서로 주문을 냈습니다. 거절할 수 없습니다 — 전환한 주문은 상세의 「전환 현황」에서 확인하십시오.",
          { quoteStatus: "converted" }
        )
      if (q.status === "rejected" || q.status === "withdrawn")
        return quoteClosed(q)
      const requoted = await requotedClosed(tx, q)
      if (requoted) return requoted
      const now = await nowMs(tx)
      await tx`update quotes set status = 'rejected', reject_reason = ${reason} where id = ${id}`
      const acc = (await loadAccount(tx, q.account_id))!
      const mail = quoteRejectedMail(q.number, reason)
      await sendMail(tx, noticeTo(acc), mail.subject, mail.body, now)
      await record(
        tx,
        actorOf(me),
        "quote.reject",
        { type: "quote", id: q.id, label: `${q.number} ${acc.company.name}` },
        `견적 거절 — 사유: ${reason}`
      )
      const [after] = await loadAllQuotes(tx, id)
      return { status: 200, body: await quoteDetailOf(tx, after!, rules, now) }
    },
    keyReused()
  )
}

export async function offerQuote(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "견적서(lines — 품목마다 productId · quotedPackPrice, validUntil)를 JSON 객체로 보내 주십시오."
    )
  const b = body as { lines?: unknown; validUntil?: unknown; reply?: unknown }
  if (!Array.isArray(b.lines))
    return badRequest("견적 품목(lines)은 배열로 보내 주십시오.")
  if (b.reply !== undefined && b.reply !== null && typeof b.reply !== "string")
    return badRequest("담당자 답변(reply)은 글로 보내 주십시오.")
  return remembered(
    sql,
    rules,
    `quote-offer:${id}:${me.id}`,
    key,
    b,
    async (tx) => {
      const [q] = await loadAllQuotes(tx, id, true)
      if (!q) return quoteNotFound(id)
      if (st === "conflict" || q.status === "converted")
        return problem(
          409,
          "QUOTE_ALREADY_CONVERTED",
          "이미 주문으로 전환된 견적입니다",
          "거래처가 이 견적서로 주문을 냈습니다. 견적서를 다시 보낼 수 없습니다 — 전환한 주문은 상세의 「전환 현황」에서 확인하십시오.",
          { quoteStatus: "converted" }
        )
      if (q.status === "rejected" || q.status === "withdrawn")
        return quoteClosed(q)
      const requoted = await requotedClosed(tx, q)
      if (requoted) return requoted
      const sent = b.lines as {
        productId?: unknown
        quotedPackPrice?: unknown
      }[]
      const errors: FieldError[] = []
      const prices = new Map<string, number>()
      for (const l of q.lines) {
        const v = sent.find((x) => x.productId === l.productId)?.quotedPackPrice
        if (
          typeof v !== "number" ||
          !Number.isInteger(v) ||
          v < 1 || // 0원 견적 → 0원 주문(C01 · 결정 Q11)
          v > MONEY_MAX
        )
          errors.push({
            field: `lines.${l.productId}`,
            message: `${l.sku} 견적 단가를 1 이상 ${MONEY_MAX.toLocaleString("ko-KR")} 이하 정수(원 · 묶음 하나)로 넣어 주십시오.`,
          })
        else prices.set(l.productId, v)
      }
      const now = await nowMs(tx)
      const until =
        typeof b.validUntil === "string" ? Date.parse(b.validUntil) : NaN
      if (Number.isNaN(until))
        errors.push({
          field: "validUntil",
          message: "유효기한을 날짜로 넣어 주십시오.",
        })
      else if (until <= now)
        errors.push({
          field: "validUntil",
          message:
            "유효기한은 오늘 이후로 넣어 주십시오(지난 날짜면 거래처가 전환할 수 없습니다).",
        })
      else if (until > now + QUOTE_VALID_MAX_MS)
        errors.push({
          field: "validUntil",
          message: "유효기한은 1년 안으로 넣어 주십시오.",
        })
      const reply =
        typeof b.reply === "string" && b.reply.trim() ? b.reply.trim() : null
      if (reply && reply.length > 1000)
        errors.push({
          field: "reply",
          message: "담당자 답변은 1,000자까지입니다. 줄여 주십시오.",
        })
      if (errors.length) return invalid(errors)
      // 담당자 답(1.10.0 · 9-② — 거래처 메모에 대한 답 · 다시 보내면 새 답으로)
      await tx`update quotes set reply = ${reply} where id = ${id}`
      const again = q.status === "offered"
      const acc = (await loadAccount(tx, q.account_id))!
      await staff.offerQuote(
        tx,
        { id, number: q.number, email: noticeTo(acc) },
        new Map(q.lines.map((l) => [l.productId, prices.get(l.productId)!])),
        until,
        me.name,
        now,
        reply
      )
      const [after] = await loadAllQuotes(tx, id)
      const t = quoteTotals(after!, rules.vatRate)!
      await record(
        tx,
        actorOf(me),
        "quote.offer",
        { type: "quote", id: q.id, label: `${q.number} ${acc.company.name}` },
        `${again ? "견적서 다시 보냄" : "견적서 보냄"} — 합계 ${formatWon(t.total)}(부가세 포함) · 유효기한 ${formatDate(new Date(until - 1))}`
      )
      return { status: 200, body: await quoteDetailOf(tx, after!, rules, now) }
    },
    keyReused()
  )
}

// ── 주문(M07) ──────────────────────────────────────────────

const orderExtras = async (db: Db, id: string) =>
  (
    await db<
      { staff_memo: string | null; refunded_at: Date | null }[]
    >`select staff_memo, refunded_at from orders where id = ${id}`
  )[0]!

function paymentOf(o: Order, rules: Settings) {
  return {
    method: o.payment.method,
    status: o.payment.status,
    amount: o.totals.total,
    ...paymentInfoOf(o, rules),
    deadline: o.status === "awaiting_payment" ? o.payment.deadline : null,
    paidAt: o.payment.paidAt,
    failReason: o.payment.failReason,
  }
}

/** 주문이 온 견적(1.11.0 · 다 — 목록 · 상세 같은 칸) */
const quoteRefs = async (db: Db) =>
  new Map(
    (
      await db<{ id: string; number: string }[]>`select id, number from quotes`
    ).map((q) => [q.id, q])
  )

function orderSummaryOf(
  o: Order,
  accounts: Map<string, Account>,
  rules: Settings,
  quotes: Map<string, { id: string; number: string }>
) {
  const q = o.quoteId ? quotes.get(o.quoteId) : undefined
  return {
    id: o.id,
    number: o.number,
    status: o.status,
    placedAt: o.placedAt,
    accountId: o.accountId,
    companyName: accounts.get(o.accountId)?.company.name ?? "",
    total: o.totals.total,
    lineCount: o.lines.length,
    firstLineName: o.lines[0]?.name ?? "",
    payment: paymentOf(o, rules),
    quote: q ? { id: q.id, number: q.number } : null,
  }
}

/** 지금 담당자가 할 수 있는 것(MA08) — 전이표(A41) + 바로잡기(MA24). 입금 확인 되돌리기 · 담당자 주문 취소는 최고 관리자에게만 */
function actionsOf(o: Order, me: AdminRow, now: number) {
  const canRevert = can(me.role, "revert_payment")
  const out: string[] = []
  const pay = o.payment
  if (o.status === "awaiting_payment" && pay.method === "transfer")
    out.push("confirm_transfer")
  if (o.status === "awaiting_payment" && pay.method === "card")
    out.push("confirm_card")
  if (o.status === "paid") out.push("prepare")
  if (o.status === "preparing") out.push("ship")
  if (o.status === "cancel_requested") out.push("complete_cancel")
  if (o.status === "return_requested") out.push("complete_return")
  // 요청 거절(1.10.0 · 6-① — 사유 필수 · 요청 전 상태로)
  if (o.status === "cancel_requested" || o.status === "return_requested")
    out.push("reject_claim")
  if (pay.status === "refund_pending") out.push("complete_refund")
  if (o.status === "shipped") out.push("edit_shipment")
  if (o.status === "preparing") out.push("revert_prepare")
  if (
    canRevert &&
    o.status === "paid" &&
    pay.method === "transfer" &&
    pay.status === "paid" &&
    now <= Date.parse(pay.deadline)
  )
    out.push("revert_transfer")
  // 맨 끝 — 주 단추가 되지 않게(1.8.0 Q09 · 입금 대기 · 결제 완료 · 출고 준비만 · 취소 요청 중은 「취소 완료」로)
  if (
    can(me.role, "cancel_order") &&
    (o.status === "awaiting_payment" ||
      o.status === "paid" ||
      o.status === "preparing")
  )
    out.push("cancel_order")
  return out
}

async function orderDetailOf(db: Db, o: Order, me: AdminRow, rules: Settings) {
  const accounts = await accountsById(db)
  const a = accounts.get(o.accountId)!
  const [q] = o.quoteId
    ? await db<
        { id: string; number: string }[]
      >`select id, number from quotes where id = ${o.quoteId}`
    : []
  const x = await orderExtras(db, o.id)
  return {
    ...orderSummaryOf(o, accounts, rules, new Map(q ? [[q.id, q]] : [])),
    lines: o.lines,
    totals: o.totals,
    shipping: o.shipping,
    memo: o.memo,
    priceSource: o.priceSource,
    shipment: o.shipment,
    // 환불 계좌 번호 전체는 결제가 환불 대기일 때만(1.8.0 B09 · 결정 R05 — 이체할 때 필요) · 그 밖은 가림
    claim: o.claim && {
      ...o.claim,
      refundAccount: refundAccountView(
        o.claim.refundAccount,
        o.payment.status === "refund_pending"
      ),
    },
    history: o.history,
    account: {
      id: a.id,
      companyName: a.company.name,
      managerName: a.manager.name,
      phone: a.manager.phone,
      email: a.email,
    },
    staffMemo: x.staff_memo,
    actions: actionsOf(o, me, await nowMs(db)),
    // 환불 처리자 · 만든 관리자(1.10.0 · R18 · 요청서 3 — 이름)
    refundedBy: o.payment.refundedBy,
    createdBy: o.createdBy,
  }
}

const orderNotFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "주문을 찾을 수 없습니다",
    `${id} 주문이 없습니다. 주소가 틀렸을 수 있습니다. 목록에서 다시 찾아 주십시오.`
  )
const rejected = (
  status: string,
  payStatus: string,
  code: string,
  title: string,
  detail: string
) =>
  problem(409, code, title, detail, {
    orderStatus: status,
    paymentStatus: payStatus,
  })
/** 결제 대행사 거절 · 응답 없음(계약 1.3.0 — 어드민 목 trade.ts pgRefusal과 같은 글) */
function pgRefusal(e: PgCancelError): Reply {
  if (e.kind === "unavailable")
    return problem(
      502,
      "PG_UNAVAILABLE",
      "결제 대행사가 답하지 않았습니다",
      "주문은 그대로입니다. 잠시 뒤 같은 단추를 다시 누르십시오 — 두 번 취소되지 않습니다."
    )
  return rejected(
    e.orderStatus,
    e.paymentStatus,
    "PG_CANCEL_FAILED",
    "결제 대행사가 카드 취소를 받지 않았습니다",
    `${e.reason}. 주문 · 재고 · 결제는 그대로입니다. 결제 대행사 관리 화면에서 사유를 확인하십시오.`
  )
}
/** 검토 상태 흉내(검토 모드만 · B-44 꼴) — 카드 결제에서 받지 않음(pg_fail) · 답하지 않음(pg_down). 결제 키가 없는 견본 결제도(목은 PG가 없다) */
function pgReview(o: Order, st: BizState) {
  if (o.payment.method !== "card" || (st !== "pg_fail" && st !== "pg_down"))
    return
  const order = { status: o.status, paymentStatus: o.payment.status }
  throw st === "pg_fail"
    ? new PgCancelError(
        "refused",
        "환불할 수 있는 기간이 지났습니다",
        order,
        "검토 상태 pg_fail"
      )
    : new PgCancelError("unavailable", "", order, "검토 상태 pg_down")
}
/** 결제 대행사 응답 없음(1.8.0 — 카드 결제 확인 · 담당자 취소 · 어드민 목 pgDown과 같은 글) */
const pgDown = () =>
  problem(
    502,
    "PG_UNAVAILABLE",
    "결제 대행사가 답하지 않았습니다",
    "주문은 그대로입니다. 잠시 뒤 같은 단추를 다시 누르십시오 — 두 번 처리되지 않습니다."
  )
/**
 * 결제 대행사 조회(1.8.0 B06) — 주문 번호로. 검토 모드의 검토 상태는 흉내(어드민 목 pgLookup과 같다): pg_paid 승인됨 · pg_mismatch 금액 다름 ·
 * pg_none 승인 실패(ABORTED) · pg_down 답하지 않음. 검토 모드에 결제 키가 없으면(로컬 · 판정 표) 「결제 기록 없음」 — 키 없이는 승인이 날 수 없다
 */
async function pgLookupOf(
  o: Order,
  st: BizState,
  now: number
): Promise<PgLookup> {
  const at = new Date(now).toISOString()
  if (st === "pg_down") return { kind: "unavailable", log: "검토 상태 pg_down" }
  if (st === "pg_paid")
    return {
      kind: "approved",
      paymentKey: null,
      amount: o.totals.total,
      approvedAt: at,
      receiptUrl: null,
    }
  if (st === "pg_mismatch")
    return {
      kind: "approved",
      paymentKey: null,
      amount: o.totals.total + 1000,
      approvedAt: at,
      receiptUrl: null,
    }
  if (st === "pg_none") return { kind: "none", pgStatus: "ABORTED" }
  if (!pgReady() && loadConfig().reviewMode)
    return { kind: "none", pgStatus: null }
  return lookupByOrderId(o.number)
}
/** 조회의 답 중 바꿀 수 없는 것 — 답하지 않음은 운영 로그 ERROR · 오류 추적 뒤 502(기억하지 않음), 우리 설정 잘못은 던진다(500) */
function pgLookupFault(
  o: Order,
  pg: PgLookup & { kind: "unavailable" | "setup" },
  what: string
): never {
  const log = `PG 조회 ${pg.kind} — ${what} · 주문 ${o.id} · ${pg.log}`
  if (pg.kind === "setup") throw new Error(log)
  logLine("ERROR", log)
  reportError(new Error(log))
  throw new Unremembered(pgDown())
}
const orderTarget = (o: Order, a: Account) => ({
  type: "order",
  id: o.id,
  label: `${o.number} ${a.company.name}`,
})

export async function listOrders(
  sql: Sql,
  rules: Settings,
  query: {
    q?: string
    status?: string
    method?: string
    from?: string
    to?: string
    sort?: string
    page?: number
    size?: number
    /** 쪽 없이 전부(주문 내려받기 — 쪽마다 전체를 다시 읽어 17초가 걸렸다 · C 운영-19) */
    all?: boolean
    /** 거래처로 거르기(1.10.0 · 13-③ — 거래처 상세 「주문 전체 보기」) */
    accountId?: string
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, status, method, from, to, sort = "-placedAt" } = query
  if (status !== undefined && !ORDER_STATUSES.includes(status))
    return badRequest("상태(status)는 주문 상태 가운데 하나입니다.")
  if (method !== undefined && method !== "transfer" && method !== "card")
    return badRequest("결제 수단(method)은 transfer · card 가운데 하나입니다.")
  const day = /^\d{4}-\d{2}-\d{2}$/
  if (
    (from !== undefined && !day.test(from)) ||
    (to !== undefined && !day.test(to))
  )
    return badRequest("기간(from · to)은 YYYY-MM-DD입니다.")
  if (!["-placedAt", "placedAt", "-total", "total"].includes(sort))
    return badRequest(
      "정렬(sort)은 -placedAt · placedAt · -total · total 가운데 하나입니다."
    )
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 80)
  const accounts = await accountsById(sql)
  const quotes = await quoteRefs(sql)
  let rows = (await loadOrders(sql, sql`true`)).map((o) =>
    orderSummaryOf(o, accounts, rules, quotes)
  )
  if (st === "none" || st === "empty") rows = []
  if (st === "many") {
    const base = rows
    rows = Array.from({ length: 80 }, (_, i) => {
      const b = base[i % base.length]!
      return {
        ...b,
        id: `oz-${i + 1}`,
        number: `000000-${String(9000 + i)}`,
        placedAt: new Date(Date.now() - i * 5 * 3_600_000).toISOString(),
        total: b.total + i * 1000,
      }
    })
  }
  if (st === "long")
    rows = rows.map((r, i) =>
      i % 2 === 0
        ? { ...r, companyName: LONG_COMPANY, firstLineName: LONG_NAME }
        : r
    )
  if (q) rows = rows.filter((r) => matches(q, r.number, r.companyName))
  if (status) rows = rows.filter((r) => r.status === status)
  if (query.accountId)
    rows = rows.filter((r) => r.accountId === query.accountId)
  if (method) rows = rows.filter((r) => r.payment.method === method)
  if (from) rows = rows.filter((r) => kstDate(r.placedAt) >= from)
  if (to) rows = rows.filter((r) => kstDate(r.placedAt) <= to)
  const key = sort.replace("-", "") as "placedAt" | "total"
  const dir = sort.startsWith("-") ? -1 : 1
  rows.sort((a, b) => {
    const c =
      key === "total"
        ? a.total - b.total
        : Date.parse(a.placedAt) - Date.parse(b.placedAt)
    return c * dir || b.number.localeCompare(a.number)
  })
  if (query.all)
    return { status: 200, body: { items: rows, total: rows.length } }
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getOrder(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const [o] = await loadOrders(sql, sql`id = ${id}`)
  if (!o) return orderNotFound(id)
  const a = (await loadAccount(sql, o.accountId))!
  await record(
    sql,
    actorOf(me),
    "order.view",
    orderTarget(o, a),
    "주문 상세를 열었음"
  )
  const d = await orderDetailOf(sql, o, me, rules)
  return {
    status: 200,
    body:
      st === "long"
        ? {
            ...d,
            // 일괄 등록 주문 꼴(1.10.0 · 요청서 3 — 화면 「관리자 등록(이름)」 · 어드민 목과 같다)
            createdBy: me.name,
            priceSource: "admin",
            companyName: LONG_COMPANY,
            account: { ...d.account, companyName: LONG_COMPANY },
            lines: d.lines.map((l) => ({ ...l, name: LONG_NAME })),
            memo: "아주 긴 배송 요청이 화면을 깨지 않는지 보는 글입니다. ".repeat(
              6
            ),
          }
        : d,
  }
}

/** PATCH /admin/orders/{id} — 관리자 메모(빈 글이면 지움) */
export async function updateOrder(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const b = (body ?? {}) as { staffMemo?: unknown }
  if (
    !("staffMemo" in b) ||
    (b.staffMemo !== null && typeof b.staffMemo !== "string")
  )
    return badRequest("관리자 메모(staffMemo — 글 또는 null)를 보내 주십시오.")
  return remembered(
    sql,
    rules,
    `order-memo:${id}:${me.id}`,
    key,
    b,
    async (tx) => {
      const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
      if (!o) return orderNotFound(id)
      const text = typeof b.staffMemo === "string" ? b.staffMemo.trim() : ""
      if (text.length > STAFF_MEMO_MAX)
        return invalid([
          {
            field: "staffMemo",
            message: `관리자 메모는 ${STAFF_MEMO_MAX}자까지입니다. 줄여 주십시오.`,
          },
        ])
      const next = text || null
      const x = await orderExtras(tx, id)
      if (next !== x.staff_memo) {
        await tx`update orders set staff_memo = ${next} where id = ${id}`
        await record(
          tx,
          actorOf(me),
          "order.memo",
          orderTarget(o, (await loadAccount(tx, o.accountId))!),
          next ? "관리자 메모를 고침" : "관리자 메모를 지움"
        )
      }
      return { status: 200, body: await orderDetailOf(tx, o, me, rules) }
    },
    keyReused()
  )
}

function shipmentOf(
  raw: unknown,
  prefix: string
): [string, string] | FieldError[] {
  const s = (raw ?? {}) as { carrier?: unknown; trackingNo?: unknown }
  const no = typeof s.trackingNo === "string" ? s.trackingNo.trim() : ""
  const errors: FieldError[] = []
  if (typeof s.carrier !== "string" || !CARRIER_NAMES.includes(s.carrier))
    errors.push({
      field: `${prefix}carrier`,
      message: `택배사를 선택하십시오(${CARRIER_NAMES.join(" · ")}).`,
    })
  if (!TRACKING_PATTERN.test(no))
    errors.push({
      field: `${prefix}trackingNo`,
      message: "송장 번호는 숫자 · 하이픈 8-20자로 넣어 주십시오.",
    })
  return errors.length ? errors : [s.carrier as string, no]
}

const TO = [
  "preparing",
  "shipped",
  "canceled",
  "returned",
  "refunded",
  "paid",
  "awaiting_payment",
] as const
type To = (typeof TO)[number]
const FROM: Record<Exclude<To, "refunded">, OrderStatus> = {
  preparing: "paid",
  shipped: "preparing",
  canceled: "cancel_requested",
  returned: "return_requested",
  paid: "preparing",
  awaiting_payment: "paid",
}

/** POST /admin/orders/{id}/status — 200 · 400 · 403 · 404 · 409 · 422 */
export async function updateOrderStatus(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const b = (body ?? {}) as { to?: unknown; from?: unknown; shipment?: unknown }
  const to = b.to as To
  if (!TO.includes(to))
    return badRequest(`넘길 상태(to)는 ${TO.join(" · ")} 가운데 하나입니다.`)
  if (
    b.from !== undefined &&
    !(typeof b.from === "string" && ORDER_STATUSES.includes(b.from))
  )
    return badRequest("화면이 본 상태(from)는 주문 상태 가운데 하나입니다.")
  if (to === "awaiting_payment" && !can(me.role, "revert_payment"))
    return forbidden("revert_payment")
  try {
    return await remembered(
      sql,
      rules,
      `order-status:${id}:${me.id}`,
      key,
      b,
      async (tx: TransactionSql) => {
        const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
        if (!o) return orderNotFound(id)
        const a = (await loadAccount(tx, o.accountId))!
        if (
          st === "conflict" ||
          (b.from !== undefined && b.from !== o.status)
        ) {
          const nowStatus = st === "conflict" ? "canceled" : o.status
          return rejected(
            nowStatus,
            o.payment.status,
            "STATUS_CHANGED",
            "다른 곳에서 이미 바뀐 주문입니다",
            `이 주문은 지금 「${statusName(nowStatus, o.payment.method)}」입니다. 화면을 새로 고쳐 지금 상태를 확인한 뒤 다시 처리하십시오.`
          )
        }
        const now = await nowMs(tx)
        const before = o.status
        const said: string[] = []
        if (to === "refunded") {
          if (o.payment.status !== "refund_pending")
            return rejected(
              o.status,
              o.payment.status,
              "TRANSITION_NOT_ALLOWED",
              "환불 대기 주문이 아닙니다",
              `결제가 지금 「${PAYMENT_STATUS_LABEL[o.payment.status]}」입니다. 환불 완료는 환불 대기일 때만 할 수 있습니다.`
            )
          pgReview(o, st)
          await staff.advanceOrder(tx, o, a, "refunded", null, now, me.name)
          await record(
            tx,
            actorOf(me),
            "order.status",
            orderTarget(o, a),
            `결제 환불 대기 → 환불 완료 — ${formatWon(o.totals.total)}`
          )
          const [after] = await loadOrders(tx, tx`id = ${id}`)
          return {
            status: 200,
            body: await orderDetailOf(tx, after!, me, rules),
          }
        }
        if (o.status !== FROM[to])
          return rejected(
            o.status,
            o.payment.status,
            "TRANSITION_NOT_ALLOWED",
            "지금 상태에서는 할 수 없습니다",
            `이 주문은 「${statusName(o.status, o.payment.method)}」입니다. 「${statusName(FROM[to], o.payment.method)}」에서만 ${josa(`「${statusName(to, o.payment.method)}」`, "으로/로")} ${to === "paid" || to === "awaiting_payment" ? "되돌릴" : "넘길"} 수 있습니다. 화면을 새로 고쳐 지금 상태를 확인하십시오.`
          )
        let shipment: { carrier: string; trackingNo: string } | null = null
        if (to === "shipped") {
          const sh = shipmentOf(b.shipment, "shipment.")
          if (typeof sh[0] !== "string") return invalid(sh as FieldError[])
          const [carrier, trackingNo] = sh as [string, string]
          shipment = { carrier, trackingNo }
        }
        if (to === "awaiting_payment") {
          if (o.payment.method !== "transfer" || o.payment.status !== "paid")
            return rejected(
              o.status,
              o.payment.status,
              "TRANSITION_NOT_ALLOWED",
              "무통장 입금으로 확인한 주문이 아닙니다",
              "입금 확인 되돌리기는 무통장 입금으로 결제 완료된 주문만 할 수 있습니다."
            )
          if (now > Date.parse(o.payment.deadline))
            return rejected(
              o.status,
              o.payment.status,
              "REVERT_DEADLINE_PASSED",
              "입금 기한이 지나 되돌릴 수 없습니다",
              `입금 기한(${formatDate(Date.parse(o.payment.deadline) - 1)})이 지나, 되돌리면 바로 자동 취소 대상이 됩니다. 잘못 확인한 입금이면 거래처와 연락해 처리하고 관리자 메모에 남기십시오.`
            )
        }
        if (to === "canceled") pgReview(o, st)
        said.push(
          ...(await staff.advanceOrder(tx, o, a, to, shipment, now, me.name))
        )
        await record(
          tx,
          actorOf(me),
          "order.status",
          orderTarget(o, a),
          [
            `${statusName(before, o.payment.method)} → ${statusName(to, o.payment.method)}`,
            ...said,
          ].join(" · ")
        )
        const [after] = await loadOrders(tx, tx`id = ${id}`)
        return { status: 200, body: await orderDetailOf(tx, after!, me, rules) }
      },
      keyReused()
    )
  } catch (error) {
    // 결제 대행사가 받지 않음 · 답하지 않음 — 트랜잭션 · 재전송 기록 줄이 되돌아간 뒤 여기서 답한다(같은 키로 다시 누르면 다시 요청 — 기억된 거절이 오지 않게)
    if (error instanceof PgCancelError) return pgRefusal(error)
    throw error
  }
}

/** PATCH /admin/orders/{id}/shipment — 송장 고치기(출고 완료에서만 · MA24 ①) */
export async function updateShipment(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("송장(carrier · trackingNo)을 JSON 객체로 보내 주십시오.")
  return remembered(
    sql,
    rules,
    `order-shipment:${id}:${me.id}`,
    key,
    body,
    async (tx) => {
      const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
      if (!o) return orderNotFound(id)
      if (st === "conflict")
        return rejected(
          "canceled",
          o.payment.status,
          "STATUS_CHANGED",
          "다른 곳에서 이미 바뀐 주문입니다",
          "이 주문은 지금 「취소」입니다. 화면을 새로 고쳐 지금 상태를 확인한 뒤 다시 처리하십시오."
        )
      if (o.status !== "shipped" || !o.shipment)
        return rejected(
          o.status,
          o.payment.status,
          "NOT_SHIPPED",
          "출고 완료 주문이 아닙니다",
          `이 주문은 「${statusName(o.status, o.payment.method)}」입니다. 송장은 출고 완료 주문에서만 고칠 수 있습니다.`
        )
      const sh = shipmentOf(body, "")
      if (typeof sh[0] !== "string") return invalid(sh as FieldError[])
      const [carrier, trackingNo] = sh as [string, string]
      const prev = `${o.shipment.carrier} ${o.shipment.trackingNo}`
      if (
        carrier !== o.shipment.carrier ||
        trackingNo !== o.shipment.trackingNo
      ) {
        await tx`update orders set ship_carrier = ${carrier}, ship_tracking_no = ${trackingNo}, ship_tracking_url = ${CARRIERS[carrier]!} where id = ${id}`
        // 이력에 송장 고침 한 줄(1.10.0 · 마-11 — 거래처 메일은 보내지 않는다)
        await note(tx, id, o.status, "shipment_updated", await nowMs(tx))
        await record(
          tx,
          actorOf(me),
          "order.shipment",
          orderTarget(o, (await loadAccount(tx, o.accountId))!),
          `송장 ${prev} → ${carrier} ${trackingNo}`
        )
      }
      const [after] = await loadOrders(tx, tx`id = ${id}`)
      return { status: 200, body: await orderDetailOf(tx, after!, me, rules) }
    },
    keyReused()
  )
}

/** POST /admin/orders/{id}/confirm-transfer — 200 · 404 · 409 NOT_AWAITING_TRANSFER. 기한 뒤 작업 전 틈도 받아 준다(AD-04) */
export async function confirmTransfer(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  return remembered(
    sql,
    rules,
    `confirm-transfer:${id}:${me.id}`,
    key,
    null,
    async (tx) => {
      const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
      if (!o) return orderNotFound(id)
      if (
        st === "conflict" ||
        o.status !== "awaiting_payment" ||
        o.payment.method !== "transfer"
      ) {
        const status = st === "conflict" ? "paid" : o.status
        const pay = st === "conflict" ? "paid" : o.payment.status
        return rejected(
          status,
          pay,
          "NOT_AWAITING_TRANSFER",
          "무통장 입금 대기 주문이 아닙니다",
          o.payment.method === "card"
            ? "카드 결제 주문입니다. 카드 결제는 결제 대행사가 확인합니다."
            : `이 주문은 지금 「${statusName(status, o.payment.method)}」입니다. 다른 담당자가 먼저 확인했거나 입금 기한이 지나 자동 취소됐을 수 있습니다. 화면을 새로 고쳐 확인하십시오.`
        )
      }
      const now = await nowMs(tx)
      const a = (await loadAccount(tx, o.accountId))!
      await staff.confirmTransfer(tx, o, a, now)
      await record(
        tx,
        actorOf(me),
        "payment.confirm",
        orderTarget(o, a),
        `무통장 입금 확인 — ${formatWon(o.totals.total)}`
      )
      const [after] = await loadOrders(tx, tx`id = ${id}`)
      return { status: 200, body: await orderDetailOf(tx, after!, me, rules) }
    },
    keyReused()
  )
}

/** 화면이 본 상태(from) — 꼴이 틀리면 400 문구 */
const fromOf = (body: unknown): OrderStatus | string => {
  const f = (body as { from?: unknown } | null)?.from
  return typeof f === "string" && ORDER_STATUSES.includes(f)
    ? (f as OrderStatus)
    : "화면이 본 상태(from)는 주문 상태 가운데 하나입니다."
}
const isStatus = (v: string): v is OrderStatus => ORDER_STATUSES.includes(v)
const statusChanged = (o: Order, st: BizState) => {
  const nowStatus = st === "conflict" ? "canceled" : o.status
  return rejected(
    nowStatus,
    o.payment.status,
    "STATUS_CHANGED",
    "다른 곳에서 이미 바뀐 주문입니다",
    `이 주문은 지금 「${statusName(nowStatus, o.payment.method)}」입니다. 화면을 새로 고쳐 지금 상태를 확인한 뒤 다시 처리하십시오.`
  )
}

/**
 * POST /admin/orders/{id}/confirm-card — 카드 결제 확인(1.8.0 B06 · R01). 200 · 400 · 404 · 409 · 422 · 502.
 * 카드 · 입금 대기만 · 서버가 결제 대행사에 주문 번호로 조회해(화면 값을 믿지 않는다) 승인됨 · 금액 같음이면 결제 완료(paidAt = 승인 시각).
 * 주문 줄을 잠그고 부른다 — 거래처 확인 요청 · 자동 취소 작업과 겹쳐도 하나만(절대 규칙 6). 결제 기한이 지났어도 자동 취소 전이면 된다
 */
export async function confirmCard(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("화면이 본 상태(from)를 JSON 객체로 보내 주십시오.")
  const from = fromOf(body)
  if (!isStatus(from)) return badRequest(from)
  try {
    return await remembered(
      sql,
      rules,
      `confirm-card:${id}:${me.id}`,
      key,
      body,
      async (tx) => {
        const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
        if (!o) return orderNotFound(id)
        if (st === "conflict" || from !== o.status) return statusChanged(o, st)
        if (o.status !== "awaiting_payment" || o.payment.method !== "card")
          return rejected(
            o.status,
            o.payment.status,
            "TRANSITION_NOT_ALLOWED",
            "카드 결제 대기 주문이 아닙니다",
            `이 주문은 「${statusName(o.status, o.payment.method)}」 · ${o.payment.method === "card" ? "카드" : "무통장 입금"}입니다. 카드 결제 확인은 카드 · 결제 대기 주문만 할 수 있습니다. 화면을 새로 고쳐 지금 상태를 확인하십시오.`
          )
        const now = await nowMs(tx)
        const pg = await pgLookupOf(o, st, now)
        if (pg.kind === "unavailable" || pg.kind === "setup")
          pgLookupFault(o, pg, "카드 결제 확인")
        if (pg.kind === "none")
          return problem(
            409,
            "PG_NOT_APPROVED",
            "결제 대행사에 승인된 결제가 없습니다",
            `결제 대행사 상태: ${pgStatusName(pg.pgStatus)}. 거래처가 카드 결제를 끝내지 않았습니다. 결제 기한 안이면 거래처가 다시 결제할 수 있고, 주문을 정리하려면 「주문 취소」를 누르십시오.`,
            {
              orderStatus: o.status,
              paymentStatus: o.payment.status,
              pgStatus: pg.pgStatus,
            }
          )
        if (pg.amount !== o.totals.total)
          return problem(
            409,
            "PG_AMOUNT_MISMATCH",
            "승인 금액이 주문 합계와 다릅니다",
            `결제 대행사 승인 ${formatWon(pg.amount)} · 주문 합계 ${formatWon(o.totals.total)}. 결제 완료로 맞출 수 없습니다. 결제 대행사 관리 화면에서 확인한 뒤 「주문 취소」로 승인된 결제를 취소하십시오.`,
            {
              orderStatus: o.status,
              paymentStatus: o.payment.status,
              pgStatus: "DONE",
            }
          )
        const a = (await loadAccount(tx, o.accountId))!
        await staff.confirmCardApproval(tx, o, a, pg, now)
        await record(
          tx,
          actorOf(me),
          "payment.confirm",
          orderTarget(o, a),
          `카드 결제 확인 — ${formatWon(o.totals.total)}(결제 대행사 승인)`
        )
        const [after] = await loadOrders(tx, tx`id = ${id}`)
        return {
          status: 200,
          body: await orderDetailOf(tx, after!, me, rules),
        }
      },
      keyReused()
    )
  } catch (error) {
    if (error instanceof Unremembered) return error.reply
    throw error
  }
}

/** 환불 계좌(요청 — 전체 번호 · 계약 BankAccount) — 틀리면 칸 오류(어드민 목 refundAccountOf와 같은 글) */
function refundAccountIn(
  v: unknown,
  errors: FieldError[]
): { bank: string; number: string; holder: string } | null {
  const a = v as { bank?: unknown; number?: unknown; holder?: unknown } | null
  const bank = typeof a?.bank === "string" ? a.bank.trim() : ""
  const number = typeof a?.number === "string" ? a.number.trim() : ""
  const holder = typeof a?.holder === "string" ? a.holder.trim() : ""
  if (
    !a ||
    !isBank(bank) ||
    !holder ||
    holder.length > 30 ||
    !/^[0-9-]{6,20}$/.test(number)
  ) {
    errors.push({
      field: "refundAccount",
      message:
        "무통장으로 입금된 주문입니다. 환불할 계좌(은행은 목록에서 선택하거나 「기타: 은행 이름」 · 계좌 번호 · 예금주)를 넣어 주십시오.",
    })
    return null
  }
  return { bank, number, holder }
}

/**
 * POST /admin/orders/{id}/cancel — 담당자 주문 취소(1.8.0 Q09 · 결정 12-4 최고 관리자만). 200 · 400 · 403 · 404 · 409 · 422 · 502.
 * 입금 대기 · 결제 완료 · 출고 준비만. 결제 상태별(계약 설명 · 변경안 5절): 무통장 입금 대기 → 결제 취소 · 무통장 결제 완료 → 환불 대기(환불 계좌 필수) ·
 * 카드 입금 대기 → 주문 번호로 조회해 승인된 결제가 있으면(승인 유실) 전액 취소 · 카드 결제 완료 → 결제 키로 전액 취소.
 * 결제 대행사가 받지 않음 409 PG_CANCEL_FAILED · 답하지 않음 502 — 둘 다 아무것도 바뀌지 않고 기억하지 않는다(같은 멱등 키 cancel-<주문>이라 두 번 취소되지 않는다).
 * 주문 줄을 잠그고 판정한다 — 거래처 「취소 요청」 · 자동 취소 작업과 겹쳐도 하나만(절대 규칙 6)
 */
/** POST /admin/orders/{id}/claim/reject — 취소 · 반품 요청 거절(1.10.0 · 6-①) · 사유 2-200자 · 요청 전 상태로 · 이력 claim_rejected · 거래처 메일 · 감사 order.claim_reject */
export async function rejectClaim(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const raw = (body as { reason?: unknown } | null)?.reason
  if (typeof raw !== "string")
    return badRequest("거절 사유(reason)를 글로 보내 주십시오.")
  const reason = raw.trim()
  if (reason.length < 2 || reason.length > 200)
    return invalid([
      {
        field: "reason",
        message:
          "거절 사유를 2자 이상 200자 이하로 넣어 주십시오. 거래처가 주문 상세에서 그대로 읽습니다.",
      },
    ])
  return remembered(
    sql,
    rules,
    `claim-reject:${id}:${me.id}`,
    key,
    { reason },
    async (tx) => {
      const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
      if (!o) return orderNotFound(id)
      if (o.status !== "cancel_requested" && o.status !== "return_requested")
        return rejected(
          o.status,
          o.payment.status,
          "TRANSITION_NOT_ALLOWED",
          "열린 요청이 없습니다",
          `이 주문은 「${statusName(o.status, o.payment.method)}」입니다. 거래처가 먼저 요청을 거뒀거나 이미 처리됐습니다. 화면을 새로 고쳐 지금 상태를 확인하십시오.`
        )
      const now = await nowMs(tx)
      const kind = o.status === "cancel_requested" ? "취소" : "반품"
      const back = await closeClaim(tx, o, "rejected", reason, me.name, now)
      const a = (await loadAccount(tx, o.accountId))!
      await mailOrder(tx, a, claimRejectedMail(o.number, kind, reason), now)
      await record(
        tx,
        actorOf(me),
        "order.claim_reject",
        orderTarget(o, a),
        `${kind} 요청 거절(→ ${statusName(back, o.payment.method)}) — 사유: ${reason}`
      )
      const [after] = await loadOrders(tx, tx`id = ${id}`)
      return { status: 200, body: await orderDetailOf(tx, after!, me, rules) }
    },
    keyReused()
  )
}

export async function cancelOrderByStaff(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!can(me.role, "cancel_order")) return forbidden("cancel_order")
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "화면이 본 상태(from) · 사유(reason)를 JSON 객체로 보내 주십시오."
    )
  const b = body as { reason?: unknown; refundAccount?: unknown }
  const from = fromOf(body)
  if (!isStatus(from)) return badRequest(from)
  if (typeof b.reason !== "string")
    return badRequest("취소 사유(reason)를 글로 보내 주십시오.")
  const reason = b.reason.trim()
  try {
    return await remembered(
      sql,
      rules,
      `order-cancel:${id}:${me.id}`,
      key,
      body,
      async (tx) => {
        const [o] = await loadOrders(tx, tx`id = ${id}`, { lock: true })
        if (!o) return orderNotFound(id)
        if (st === "conflict" || from !== o.status) return statusChanged(o, st)
        const no = (title: string, detail: string) =>
          rejected(
            o.status,
            o.payment.status,
            "TRANSITION_NOT_ALLOWED",
            title,
            detail
          )
        if (o.status === "cancel_requested")
          return no(
            "취소 요청이 들어온 주문입니다",
            "거래처가 이미 취소를 요청했습니다. 「취소 완료」로 처리하십시오."
          )
        if (
          o.status === "shipped" ||
          o.status === "return_requested" ||
          o.status === "returned"
        )
          return no(
            "출고된 주문은 취소할 수 없습니다",
            "출고 뒤에는 반품으로 처리합니다. 거래처에게 반품 요청을 안내하십시오."
          )
        if (
          o.status !== "awaiting_payment" &&
          o.status !== "paid" &&
          o.status !== "preparing"
        )
          return no(
            "이미 끝난 주문입니다",
            `이 주문은 「${statusName(o.status, o.payment.method)}」입니다. 화면을 새로 고쳐 지금 상태를 확인하십시오.`
          )
        const errors: FieldError[] = []
        if (reason.length < 2 || reason.length > 300)
          errors.push({
            field: "reason",
            message: "취소 사유를 2자 이상 300자 이하로 넣어 주십시오.",
          })
        const transferPaid =
          o.payment.method === "transfer" && o.payment.status === "paid"
        const refundAccount = transferPaid
          ? refundAccountIn(b.refundAccount, errors)
          : null
        if (errors.length) return invalid(errors)
        const now = await nowMs(tx)
        // 카드 — 결제 대행사(검토 상태 pg_fail · pg_down은 흉내 — 받지 않음 409 · 답하지 않음 502)
        let cardRefunded = false
        if (o.payment.method === "card") {
          pgReview(o, st)
          if (o.status === "awaiting_payment") {
            // 결제 키가 없으면(로컬 · 판정 표) 우리 서버로 승인이 날 수 없다 — 조회하지 않는다(검토 상태 흉내는 그대로)
            const pg =
              pgReady() || st === "pg_paid" || st === "pg_mismatch"
                ? await pgLookupOf(o, st, now)
                : ({ kind: "none", pgStatus: null } as const)
            if (pg.kind === "unavailable" || pg.kind === "setup")
              pgLookupFault(o, pg, "담당자 주문 취소")
            if (pg.kind === "approved" && pg.paymentKey) {
              await staff.cancelCard(
                o,
                pg.paymentKey,
                "담당자 취소(입금 대기 — 승인 유실)",
                `cancel-${o.id}`
              )
              await tx`update orders set pay_key = ${pg.paymentKey} where id = ${o.id}`
              cardRefunded = true
            }
          } else if (o.payKey) {
            // 결제 키가 없는 카드 결제(시드 · 시험 결제)는 결제 대행사를 부르지 않는다(취소 완료와 같다)
            await staff.cancelCard(o, o.payKey, "담당자 취소", `cancel-${o.id}`)
            cardRefunded = true
          } else cardRefunded = true
        }
        const a = (await loadAccount(tx, o.accountId))!
        const before = o.status
        const said = await staff.cancelByStaff(
          tx,
          o,
          a,
          { reason, refundAccount },
          cardRefunded,
          now,
          me.name
        )
        await record(
          tx,
          actorOf(me),
          "order.status",
          orderTarget(o, a),
          [
            `${statusName(before, o.payment.method)} → 취소(담당자)`,
            ...said,
            `사유 ${reason}`,
          ].join(" · ")
        )
        const [after] = await loadOrders(tx, tx`id = ${id}`)
        return {
          status: 200,
          body: await orderDetailOf(tx, after!, me, rules),
        }
      },
      keyReused()
    )
  } catch (error) {
    if (error instanceof PgCancelError) return pgRefusal(error)
    if (error instanceof Unremembered) return error.reply
    throw error
  }
}

// ── 결제 · 입금(M08) ───────────────────────────────────────

export async function listPayments(
  sql: Sql,
  query: {
    q?: string
    method?: string
    status?: string
    sort?: string
    page?: number
    size?: number
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, method, status, sort = "todo" } = query
  if (method !== undefined && method !== "transfer" && method !== "card")
    return badRequest("결제 수단(method)은 transfer · card 가운데 하나입니다.")
  if (status !== undefined && !PAYMENT_STATUSES.includes(status))
    return badRequest("결제 상태(status)는 결제 상태 가운데 하나입니다.")
  if (!["todo", "-placedAt", "-amount"].includes(sort))
    return badRequest(
      "정렬(sort)은 todo · -placedAt · -amount 가운데 하나입니다."
    )
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 80)
  const accounts = await accountsById(sql)
  type Row = {
    orderId: string
    orderNumber: string
    accountId: string
    companyName: string
    payer: string
    method: string
    status: string
    amount: number
    deadline: string | null
    paidAt: string | null
    orderStatus: string
    placedAt: string
  }
  let rows: Row[] = (await loadOrders(sql, sql`true`)).map((o) => {
    const a = accounts.get(o.accountId)!
    return {
      orderId: o.id,
      orderNumber: o.number,
      accountId: a.id,
      companyName: a.company.name,
      payer: a.manager.name,
      method: o.payment.method,
      status: o.payment.status,
      amount: o.totals.total,
      deadline: o.status === "awaiting_payment" ? o.payment.deadline : null,
      paidAt: o.payment.paidAt,
      orderStatus: o.status,
      placedAt: o.placedAt,
    }
  })
  if (st === "none" || st === "empty") rows = []
  if (st === "many") {
    const base = rows
    rows = Array.from({ length: 70 }, (_, i) => {
      const b = base[i % base.length]!
      return {
        ...b,
        orderId: `oz-${i + 1}`,
        orderNumber: `000000-${String(9000 + i)}`,
        amount: b.amount + i * 1000,
      }
    })
  }
  if (st === "long")
    rows = rows.map((r, i) =>
      i % 2 === 0
        ? { ...r, companyName: LONG_COMPANY, payer: "아주긴이름의주문자담당자" }
        : r
    )
  if (q)
    rows = rows.filter((r) => matches(q, r.orderNumber, r.companyName, r.payer))
  if (method) rows = rows.filter((r) => r.method === method)
  if (status) rows = rows.filter((r) => r.status === status)
  const awaiting = (r: Row) =>
    r.method === "transfer" &&
    r.status === "pending" &&
    r.orderStatus === "awaiting_payment"
  const placed = (r: Row) => Date.parse(r.placedAt)
  rows.sort((a, b) => {
    if (sort === "-amount") return b.amount - a.amount
    if (sort === "-placedAt") return placed(b) - placed(a)
    const ta = awaiting(a)
    const tb = awaiting(b)
    if (ta !== tb) return ta ? -1 : 1
    if (ta && tb) return Date.parse(a.deadline!) - Date.parse(b.deadline!)
    return placed(b) - placed(a)
  })
  return { status: 200, body: pageOf(rows, page, size) }
}
