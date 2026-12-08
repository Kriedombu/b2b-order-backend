// DB 줄 → 도메인 모양(사용자 웹 목 lib/mock/store.ts의 Stored* 와 같은 칸). 읽기만 — 바꾸는 쿼리는 연산 파일(cart.ts · orders.ts · review.ts)에 있다
// db는 연결 묶음이나 트랜잭션. lock이면 줄 잠금(select … for update — 동시 명령이 같은 줄을 읽고 쓰지 못하게 · docs/adr/0001-concurrency-guarded-by-database.md)
import { BANKS } from "./rules.ts"
import { imagesOf, type ProductImage, type ProductImages } from "../images.ts"
import { getStore } from "../storage.ts"
import type { Fragment, ISql } from "postgres"

/** 연결 묶음이나 트랜잭션 — 읽기 함수는 둘 다 받는다 */
export type Db = ISql

import type {
  AccountStatus,
  BankAccount,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Settings,
} from "../contract-types.ts"
import type { Totals } from "./rules.ts"

export type Permissions = { quote: boolean; card: boolean; transfer: boolean }

export type Account = {
  id: string
  email: string
  status: AccountStatus
  rejectReason: string | null
  /** 등급 이름(승인 뒤 — 계약 Me.grade) */
  gradeName: string | null
  permissions: Permissions
  company: {
    name: string
    bizNo: string
    ceo: string
    address: string
    phone: string
    /** 우편번호(1.10.0 — 옛 계정은 null) */
    zip: string | null
  }
  manager: { name: string; phone: string; email: string }
  /** 처음 가입 신청한 때(1.10.0 · F가-21) */
  appliedAt: string | null
  /** 정지(1.10.0 · 8-①) — 정지 중이 아니면 null */
  suspension: { reason: string; at: string } | null
  discountRate: number
  offer: { all: boolean; except: string[]; categories: string[] }
  contractPrices: Map<string, number>
}

export type Product = {
  id: string
  sku: string
  name: string
  categoryId: string
  spec: string
  material: string
  description: string
  pack: { per: number; unit: string }
  moq: number
  step: number
  listPrice: number
  stockQty: number
  lowStock: number
  isNew: boolean
  isPick: boolean
  returnable: boolean
  discontinued: boolean
  /** 공개 대상(1.10.0 · 요청서 2) — all 모두 · selected는 audienceAccounts의 거래처에게만 */
  audience: "all" | "selected"
  audienceAccounts: string[]
  /** 사진(자리 순 · 계약 1.4.0) — products 줄이 아니라 product_images 표에서(src/images.ts) */
  images: ProductImage[]
  /** 대표 사진 키(1.5.0 — 순서와 따로 · images 안의 키) — 사진이 없으면 null */
  cover: string | null
}

export type OrderLine = {
  productId: string
  sku: string
  name: string
  spec: string
  pack: { per: number; unit: string }
  packPrice: number
  quantity: number
  lineTotal: number
  returnable: boolean
}

/** 이력 사건(1.10.0 · 마-11 — 계약 OrderHistoryEvent) */
export type OrderHistoryEvent =
  | "status"
  | "shipment_updated"
  | "claim_rejected"
  | "claim_withdrawn"
  | "refunded"

export type Order = {
  id: string
  number: string
  accountId: string
  status: OrderStatus
  placedAt: string
  lines: OrderLine[]
  totals: Totals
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
  /** 관리자 일괄 등록이면 만든 관리자 id(1.10.0 · 요청서 3) */
  createdBy: string | null
  payment: {
    method: PaymentMethod
    status: PaymentStatus
    paidAt: string | null
    failReason: string | null
    deadline: string
    /** 환불한 때(무통장 환불 완료 · 결제 뒤 카드 취소 — 1.10.0) */
    refundedAt: string | null
    /** 환불을 처리한 관리자 id(R18 — 카드 취소면 그 취소를 한 관리자 · 거래처 바로 취소면 null) */
    refundedBy: string | null
    /** 카드 영수증 주소(단골-15 · 새 결제부터) */
    receiptUrl: string | null
    /** 무통장 입금 계좌 — 주문 때 값(N01) */
    depositTo: BankAccount | null
  }
  shipment: {
    carrier: string
    trackingNo: string
    trackingUrl: string
    shippedAt: string
  } | null
  claim: {
    kind: "cancel" | "return"
    reason: string
    refundAccount: BankAccount | null
    requestedAt: string
    /** 누가 만들었나 — dealer 거래처 요청 · staff 담당자 취소(1.8.0 Q09) */
    requestedBy: "dealer" | "staff"
  } | null
  history: { status: OrderStatus; at: string; event: OrderHistoryEvent }[]
  /** 끝난 마지막 요청(1.10.0 — 거절 사유를 거래처가 본다) */
  lastClaim: {
    kind: "cancel" | "return"
    outcome: "done" | "rejected" | "withdrawn"
    reason: string | null
    at: string
  } | null
  /** 승인된 카드 결제의 PG 결제 키(응답에 싣지 않는다 — 취소에 쓴다) */
  payKey: string | null
}

const NO_PERMISSIONS: Permissions = {
  quote: false,
  card: false,
  transfer: false,
}

const isoOf = (d: Date | null) => (d === null ? null : d.toISOString())
const bankOf = (v: unknown): BankAccount | null => {
  if (v == null) return null
  const b = v as BankAccount
  return { bank: b.bank, number: b.number, holder: b.holder }
}

export async function loadSettings(db: Db): Promise<Settings> {
  const [s] = await db<
    {
      transfer_deadline_days: number
      return_period_days: number
      quote_valid_days: number
      vat_rate: string
      deposit_bank: string
      deposit_number: string
      deposit_holder: string
      documents: { doc: "terms" | "privacy"; version: string; title: string }[]
    }[]
  >`select * from app_settings where id = 1`
  if (!s) throw new Error("운영 설정(app_settings)이 없다 — pnpm db:seed")
  return {
    transferDeadlineDays: s.transfer_deadline_days,
    depositAccount: {
      bank: s.deposit_bank,
      number: s.deposit_number,
      holder: s.deposit_holder,
    },
    returnPeriodDays: s.return_period_days,
    quoteValidDays: s.quote_valid_days,
    vatRate: Number(s.vat_rate),
    documents: s.documents.map((d) => ({
      doc: d.doc,
      version: d.version,
      title: d.title,
    })),
    banks: [...BANKS],
  }
}

type AccountRow = {
  id: string
  email: string
  status: AccountStatus
  reject_reason: string | null
  grade_name: string | null
  can_quote: boolean | null
  can_card: boolean | null
  can_transfer: boolean | null
  company_name: string
  biz_no: string
  ceo: string
  address: string
  phone: string
  zip: string | null
  first_applied_at: Date | null
  suspend_reason: string | null
  suspended_at: Date | null
  manager_name: string
  manager_phone: string
  manager_email: string
  discount_rate: string
  offer_all: boolean
  offer_except: string[]
  offer_categories: string[]
}

/** 계정 하나(등급 · 상품별 공급가 포함) — 없으면 null */
export async function loadAccount(
  db: Db,
  id: string,
  { lock = false } = {}
): Promise<Account | null> {
  const [a] = await db<AccountRow[]>`
    select a.*, g.name as grade_name, g.can_quote, g.can_card, g.can_transfer
    from accounts a left join grades g on g.id = a.grade_id
    where a.id = ${id}
    ${lock ? db`for update of a` : db``}`
  if (!a) return null
  const prices = await db<{ product_id: string; pack_price: number }[]>`
    select product_id, pack_price from account_prices where account_id = ${id}`
  return accountOf(a, prices)
}

/** 계정 전부 — 질의 둘(계정 · 공급가). 관리자 목록이 계정마다 loadAccount를 부르면 계정 수의 두 배만큼 질의가 나갔다(N2-2) */
export async function loadAccounts(db: Db): Promise<Map<string, Account>> {
  const rows = await db<AccountRow[]>`
    select a.*, g.name as grade_name, g.can_quote, g.can_card, g.can_transfer
    from accounts a left join grades g on g.id = a.grade_id`
  const prices = await db<
    { account_id: string; product_id: string; pack_price: number }[]
  >`select account_id, product_id, pack_price from account_prices`
  const byAccount = new Map<
    string,
    { account_id: string; product_id: string; pack_price: number }[]
  >()
  for (const p of prices) {
    const list = byAccount.get(p.account_id)
    if (list) list.push(p)
    else byAccount.set(p.account_id, [p])
  }
  return new Map(
    rows.map((a) => [a.id, accountOf(a, byAccount.get(a.id) ?? [])])
  )
}

function accountOf(
  a: AccountRow,
  prices: { product_id: string; pack_price: number }[]
): Account {
  const approved = a.status === "approved" && a.grade_name !== null
  return {
    id: a.id,
    email: a.email,
    status: a.status,
    rejectReason: a.reject_reason,
    gradeName: approved ? a.grade_name : null,
    permissions: approved
      ? {
          quote: a.can_quote === true,
          card: a.can_card === true,
          transfer: a.can_transfer === true,
        }
      : NO_PERMISSIONS,
    company: {
      name: a.company_name,
      bizNo: a.biz_no,
      ceo: a.ceo,
      address: a.address,
      phone: a.phone,
      zip: a.zip,
    },
    manager: {
      name: a.manager_name,
      phone: a.manager_phone,
      email: a.manager_email,
    },
    appliedAt: a.first_applied_at?.toISOString() ?? null,
    suspension:
      a.status === "suspended" && a.suspended_at
        ? { reason: a.suspend_reason ?? "", at: a.suspended_at.toISOString() }
        : null,
    discountRate: Number(a.discount_rate),
    offer: {
      all: a.offer_all,
      except: a.offer_except,
      categories: a.offer_categories,
    },
    contractPrices: new Map(prices.map((p) => [p.product_id, p.pack_price])),
  }
}

type ProductRow = {
  id: string
  sku: string
  name: string
  category_id: string
  spec: string
  material: string
  description: string
  pack_per: number
  pack_unit: string
  moq: number
  step: number
  list_price: number
  stock_qty: number
  low_stock: number
  is_new: boolean
  is_pick: boolean
  returnable: boolean
  discontinued: boolean
  audience: "all" | "selected"
}

const toProduct = (
  p: ProductRow,
  { images, cover }: ProductImages,
  audienceAccounts: string[] = []
): Product => ({
  audience: p.audience,
  audienceAccounts,
  id: p.id,
  sku: p.sku,
  name: p.name,
  categoryId: p.category_id,
  spec: p.spec,
  material: p.material,
  description: p.description,
  pack: { per: p.pack_per, unit: p.pack_unit },
  moq: p.moq,
  step: p.step,
  listPrice: p.list_price,
  stockQty: p.stock_qty,
  lowStock: p.low_stock,
  isNew: p.is_new,
  isPick: p.is_pick,
  returnable: p.returnable,
  discontinued: p.discontinued,
  images,
  cover,
})

/** 상품들 — ids가 없으면 모두. lock이면 id 순으로 줄 잠금(두 주문이 서로 다른 순서로 잠가 교착하지 않게) */
export async function loadProducts(
  db: Db,
  ids?: string[],
  { lock = false } = {}
): Promise<Product[]> {
  const rows = await db<ProductRow[]>`
    select * from products
    ${ids ? db`where id = any(${ids})` : db``}
    order by id
    ${lock ? db`for update` : db``}`
  const images = await imagesOf(
    db,
    getStore(),
    rows.map((r) => r.id)
  )
  // 공개 대상 거래처(audience selected인 상품만 줄이 있다)
  const aud = await db<{ product_id: string; account_id: string }[]>`
    select product_id, account_id from product_audience
    where product_id = any(${rows.map((r) => r.id)}) order by account_id`
  const audOf = new Map<string, string[]>()
  for (const a of aud) {
    const l = audOf.get(a.product_id)
    if (l) l.push(a.account_id)
    else audOf.set(a.product_id, [a.account_id])
  }
  return rows.map((r) =>
    toProduct(
      r,
      images.get(r.id) ?? { images: [], cover: null },
      audOf.get(r.id) ?? []
    )
  )
}

type OrderRow = {
  id: string
  number: string
  account_id: string
  status: OrderStatus
  placed_at: Date
  subtotal: number
  vat: number
  shipping_fee: number
  total: number
  ship_receiver: string
  ship_phone: string
  ship_zip: string
  ship_address: string
  ship_detail: string | null
  memo: string | null
  price_source: "cart" | "quote" | "admin"
  quote_id: string | null
  created_by: string | null
  refunded_at: Date | null
  refunded_by: string | null
  receipt_url: string | null
  deposit_to: unknown
  pay_method: PaymentMethod
  pay_status: PaymentStatus
  paid_at: Date | null
  fail_reason: string | null
  pay_deadline: Date
  pay_key: string | null
  ship_carrier: string | null
  ship_tracking_no: string | null
  ship_tracking_url: string | null
  shipped_at: Date | null
  claim_kind: "cancel" | "return" | null
  claim_reason: string | null
  claim_refund_account: unknown
  claim_requested_at: Date | null
  claim_by: "dealer" | "staff"
}

type LineRow = {
  order_id: string
  product_id: string
  sku: string
  name: string
  spec: string
  pack_per: number
  pack_unit: string
  pack_price: number
  quantity: number
  line_total: number
  returnable: boolean
}

/** 주문들(줄 · 이력 포함) — 거르기는 부르는 쪽이 where 조각으로. 정렬은 최근 것부터 · 동점이면 id 번호 내림차순(인수인계 §4 권고 — 길이 먼저라 or-10 > or-9) */
export async function loadOrders(
  db: Db,
  where: Fragment,
  { lock = false } = {}
): Promise<Order[]> {
  const rows = await db<OrderRow[]>`
    select * from orders where ${where}
    order by placed_at desc, length(id) desc, id desc
    ${lock ? db`for update` : db``}`
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const lines = await db<LineRow[]>`
    select * from order_lines where order_id = any(${ids}) order by order_id, line_no`
  const history = await db<
    {
      order_id: string
      status: OrderStatus
      at: Date
      event: OrderHistoryEvent
    }[]
  >`
    select order_id, status, at, event from order_history where order_id = any(${ids}) order by id`
  const closed = await db<
    {
      order_id: string
      kind: "cancel" | "return"
      outcome: "done" | "rejected" | "withdrawn"
      outcome_reason: string | null
      outcome_at: Date
    }[]
  >`
    select distinct on (order_id) order_id, kind, outcome, outcome_reason, outcome_at from order_claims
    where order_id = any(${ids}) and outcome is not null order by order_id, id desc`
  const lastClaimOf = new Map(closed.map((c) => [c.order_id, c]))
  // 주문마다 전체 줄을 거르면 주문 수 × 줄 수(N2-2) — 한 번 묶어 둔다(순서는 질의 순서 그대로)
  const group = <T extends { order_id: string }>(list: T[]) => {
    const m = new Map<string, T[]>()
    for (const x of list) {
      const g = m.get(x.order_id)
      if (g) g.push(x)
      else m.set(x.order_id, [x])
    }
    return m
  }
  const linesOf = group(lines)
  const historyOf = group(history)
  return rows.map((o) => ({
    id: o.id,
    number: o.number,
    accountId: o.account_id,
    status: o.status,
    placedAt: o.placed_at.toISOString(),
    lines: (linesOf.get(o.id) ?? []).map((l) => ({
      productId: l.product_id,
      sku: l.sku,
      name: l.name,
      spec: l.spec,
      pack: { per: l.pack_per, unit: l.pack_unit },
      packPrice: l.pack_price,
      quantity: l.quantity,
      lineTotal: l.line_total,
      returnable: l.returnable,
    })),
    totals: {
      subtotal: o.subtotal,
      vat: o.vat,
      shipping: o.shipping_fee,
      total: o.total,
    },
    shipping: {
      receiver: o.ship_receiver,
      phone: o.ship_phone,
      zip: o.ship_zip,
      address: o.ship_address,
      detail: o.ship_detail,
    },
    memo: o.memo,
    priceSource: o.price_source,
    quoteId: o.quote_id,
    createdBy: o.created_by,
    payment: {
      method: o.pay_method,
      status: o.pay_status,
      paidAt: isoOf(o.paid_at),
      failReason: o.fail_reason,
      deadline: o.pay_deadline.toISOString(),
      refundedAt: isoOf(o.refunded_at),
      refundedBy: o.refunded_by,
      receiptUrl: o.receipt_url,
      depositTo: o.pay_method === "transfer" ? bankOf(o.deposit_to) : null,
    },
    shipment:
      o.ship_carrier === null || o.shipped_at === null
        ? null
        : {
            carrier: o.ship_carrier,
            trackingNo: o.ship_tracking_no ?? "",
            trackingUrl: o.ship_tracking_url ?? "",
            shippedAt: o.shipped_at.toISOString(),
          },
    claim:
      o.claim_kind === null || o.claim_requested_at === null
        ? null
        : {
            kind: o.claim_kind,
            reason: o.claim_reason ?? "",
            refundAccount: bankOf(o.claim_refund_account),
            requestedAt: o.claim_requested_at.toISOString(),
            requestedBy: o.claim_by,
          },
    history: (historyOf.get(o.id) ?? []).map((h) => ({
      status: h.status,
      at: h.at.toISOString(),
      event: h.event,
    })),
    payKey: o.pay_key,
    lastClaim: ((c) =>
      c
        ? {
            kind: c.kind,
            outcome: c.outcome,
            reason: c.outcome === "rejected" ? c.outcome_reason : null,
            at: c.outcome_at.toISOString(),
          }
        : null)(lastClaimOf.get(o.id)),
  }))
}
