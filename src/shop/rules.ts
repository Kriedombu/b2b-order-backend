// 거래 규칙(순수 함수 — DB 없음). 사용자 웹 목(lib/mock/service.ts · commerce.ts)의 규칙을 그대로 옮겼다 — 판정 표 기대값이 그 규칙에서 왔다
//   보는 사람 셋: 손님 · 승인 전 — 상품은 보되 가격 null(A1 · A2) / 거래처(승인) — 판매 가능 상품만(A4) · 거래처 가격(A5)
//   가격(A5): 거래처 상품별 공급가 → 기본가 × (1 − 할인율, 원 미만 버림 — A38) → 기본가. 근거는 응답에 싣지 않는다(사용자 결정 2026-10-23)
//   부가세: 공급가 합 × 부가세율, 원 미만 버림(A38) · 배송비 0(A28)
import type {
  CartLineNotice,
  CartRejectionCode,
  OrderAction,
  StockLevel,
} from "../contract-types.ts"
import { endOfKstDay } from "../clock.ts"
import type { Account, Order, Product } from "./data.ts"

export type Price = { packPrice: number; unitPrice: number }
export type Totals = {
  subtotal: number
  vat: number
  shipping: number
  total: number
}

/** 거래처에 열린 상품인가(A4) — 거래처의 판매 상품 방식 그리고 상품의 공개 대상(1.10.0 · 요청서 2 — selected면 목록에 있어야) */
export function offered(acc: Account, p: Product): boolean {
  const byAccount = acc.offer.all
    ? !acc.offer.except.includes(p.id)
    : acc.offer.categories.includes(p.categoryId)
  return (
    byAccount &&
    (p.audience !== "selected" || p.audienceAccounts.includes(acc.id))
  )
}

/** 열리지 않은 까닭(1.13.0 · 7차 10 — 어드민 상품별 가격 줄 배지) — 열렸으면 null · 계정 판매 범위가 먼저(전체 − 뺄 상품이면 restricted · 고른 분류 밖이면 out_of_category), 그다음 공개 대상(audience) */
export function notOfferedBy(
  acc: Account,
  p: Product
): "restricted" | "out_of_category" | "audience" | null {
  if (
    acc.offer.all
      ? acc.offer.except.includes(p.id)
      : !acc.offer.categories.includes(p.categoryId)
  )
    return acc.offer.all ? "restricted" : "out_of_category"
  if (p.audience === "selected" && !p.audienceAccounts.includes(acc.id))
    return "audience"
  return null
}

/** 보는 사람에게 보이는가 — 손님 · 승인 전이면 공개 대상 「모두」인 것(결정 ④ — 고른 거래처만인 상품은 숨김), 거래처면 열린 것만. 판매 중지는 여기서 거르지 않는다(목록 · 수는 따로 뺀다 · 상세는 연다) */
export const visible = (dealer: Account | null, p: Product) =>
  dealer ? offered(dealer, p) : p.audience !== "selected"

/** 거래처 가격(A5) — 정수 곱셈으로 떠돌이 소수 오차 없이 */
export function priceFor(acc: Account, p: Product): Price {
  const contract = acc.contractPrices.get(p.id)
  const rate = acc.discountRate
  const packPrice =
    contract != null
      ? contract
      : rate > 0
        ? Math.floor(
            (p.listPrice * (10_000 - Math.round(rate * 10_000))) / 10_000
          )
        : p.listPrice
  return { packPrice, unitPrice: Math.floor(packPrice / p.pack.per) }
}

/** 값 상한(B04) — 돈 · 수량 칸이 DB integer(2^31-1)라 넘으면 500이었다. 상한은 구현 판단(2026-11-07) */
export const INT_MAX = 2_147_483_647
export const QTY_MAX = 100_000_000
export const MONEY_MAX = 1_000_000_000

/** 재고 표시 — MOQ보다 적으면 한 번도 주문할 수 없으니 「없음」(B01: 재고 7 · MOQ 10이 「있음」이고 담기가 켜졌다) */
export function stockLevel(p: Product): StockLevel {
  if (p.stockQty <= 0 || p.stockQty < p.moq) return "out"
  return p.stockQty <= p.lowStock ? "low" : "in"
}

/** 계약 ProductSummary — 칸 순서는 계약 required 순서 */
export function toSummary(dealer: Account | null, p: Product) {
  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    categoryId: p.categoryId,
    spec: p.spec,
    pack: { per: p.pack.per, unit: p.pack.unit },
    moq: p.moq,
    step: p.step,
    stock: stockLevel(p),
    isNew: p.isNew,
    isPick: p.isPick,
    returnable: p.returnable,
    price: dealer ? priceFor(dealer, p) : null,
    /** 대표 사진(관리자가 정함 — 순서의 첫째가 아닐 수 있다 · 계약 1.5.0) — 없으면 null */
    image: p.images.find((x) => x.key === p.cover) ?? null,
  }
}

/** 금액(A38) — vatRate는 소수 셋째 자리까지(설정 칸 numeric(4,3)) · 정수 셈 */
export function totalsOf(
  lines: { packPrice: number; quantity: number }[],
  vatRate: number
): Totals {
  const subtotal = lines.reduce((a, l) => a + l.packPrice * l.quantity, 0)
  const vat = Math.floor((subtotal * Math.round(vatRate * 1000)) / 1000)
  return { subtotal, vat, shipping: 0, total: subtotal + vat }
}

/** 견적서 한 판(quotes.offers jsonb — 보낼 때마다 한 판 · reply는 1.11.0부터) */
export type OfferRecord = {
  sentAt: string | null
  sentBy?: string | null
  validUntil: string
  reply?: string | null
  lines: { productId: string; quotedPackPrice: number }[]
}

/** 견적서 차수 기록(1.11.0 · 나) — 최근 판부터 · 합계는 견적 수량으로 다시 센다.
 *  답은 그 판에 든 것 — 1.11.0 전에 보낸 판은 답이 없어 마지막 판만 quotes.reply로 채운다(그 앞은 null) */
export function offerRecords(
  offers: readonly OfferRecord[],
  quantities: ReadonlyMap<string, number>,
  lastReply: string | null,
  vatRate: number
) {
  return offers
    .map((v, i) => ({
      no: i + 1,
      sentAt: v.sentAt,
      sentBy: v.sentBy ?? null,
      validUntil: v.validUntil,
      total: totalsOf(
        v.lines.map((l) => ({
          packPrice: l.quotedPackPrice,
          quantity: quantities.get(l.productId) ?? 0,
        })),
        vatRate
      ).total,
      reply:
        v.reply !== undefined
          ? v.reply
          : i === offers.length - 1
            ? lastReply
            : null,
      lines: v.lines.map((l) => ({
        productId: l.productId,
        quotedPackPrice: l.quotedPackPrice,
      })),
    }))
    .reverse()
}

/** 견적 줄 사본(1.12.0 · 가 — 요청 때 품목 값 · 주문 줄 order_lines와 같은 칸) — 요청 · 다시 요청 · 시드가 같이 쓴다 */
export const lineSnapshot = (p: {
  sku: string
  name: string
  spec: string
  pack: { per: number; unit: string }
}) => ({
  sku: p.sku,
  name: p.name,
  spec: p.spec,
  pack_per: p.pack.per,
  pack_unit: p.pack.unit,
})

/** 거절 묶음에서 계약 순서로 첫 사유(「순서가 우선순위」) */
export const firstOf = <C extends string>(order: readonly C[], codes: C[]) =>
  order.find((c) => codes.includes(c)) as C

/** 담기 · 수량 판정(A6 · A21) — 걸리는 첫 사유(계약 CartRejectionCode 순서) */
export function cartCode(
  acc: Account,
  p: Product | undefined,
  quantity: number
): CartRejectionCode | null {
  if (!p || !offered(acc, p)) return "PRODUCT_NOT_OFFERED"
  if (p.discontinued) return "DISCONTINUED"
  if (quantity < p.moq) return "QTY_BELOW_MOQ"
  if (quantity % p.step) return "QTY_NOT_MULTIPLE"
  if (quantity > p.stockQty) return "OUT_OF_STOCK"
  return null
}

export function noticeOf(
  acc: Account,
  p: Product,
  item: { quantity: number; pricedAt: number | null }
): CartLineNotice {
  if (p.discontinued || !offered(acc, p)) return "unavailable"
  // 수량이 지금 MOQ · 주문 단위에 맞지 않음(1.10.0 · D21 — 주문하면 QTY_RULE이라 미리 알린다 · orderable 거짓)
  if (item.quantity < p.moq || item.quantity % p.step) return "qty_rule"
  if (item.quantity > p.stockQty) return "stock_short"
  if (item.pricedAt != null && item.pricedAt !== priceFor(acc, p).packPrice)
    return "price_changed"
  return "none"
}

/** 반품 기한(A32) — 출고일 + returnPeriodDays일 그날 24:00 */
export const returnDeadlineOf = (o: Order, returnPeriodDays: number) =>
  o.shipment
    ? endOfKstDay(Date.parse(o.shipment.shippedAt), returnPeriodDays)
    : null

/** 카드로 결제할 수 있는가 — 결제 대기 · 카드 · 아직 결제 안 됨 · 결제 기한 안(자동 취소 작업 전 틈을 막는다 — 사용자 결정 2026-10-24) */
export const payable = (o: Order, now: number) =>
  o.status === "awaiting_payment" &&
  o.payment.method === "card" &&
  o.payment.status !== "paid" &&
  now <= Date.parse(o.payment.deadline)

/** 지금 할 수 있는 것(계약 OrderAction · 검수 1-3) */
export function actionsOf(
  o: Order,
  now: number,
  returnPeriodDays: number
): OrderAction[] {
  const a: OrderAction[] = []
  if (o.status === "awaiting_payment") {
    if (payable(o, now)) a.push("pay_card")
    a.push("cancel")
  }
  if (o.status === "paid" || o.status === "preparing") a.push("request_cancel")
  const until = returnDeadlineOf(o, returnPeriodDays)
  if (
    o.status === "shipped" &&
    until !== null &&
    now <= until &&
    o.lines.every((l) => l.returnable)
  )
    a.push("request_return")
  // 거래처가 낸 열린 요청은 담당자 처리 전이면 거둔다(1.10.0 · 6-②) · 환불 대기면 환불 계좌를 고친다(R16)
  if (
    (o.status === "cancel_requested" || o.status === "return_requested") &&
    o.claim?.requestedBy === "dealer"
  )
    a.push("withdraw_claim")
  if (o.payment.status === "refund_pending" && o.payment.method === "transfer")
    a.push("refund_account")
  if (o.status !== "awaiting_payment") a.push("reorder")
  return a
}

// ── 환불 계좌 가림(계약 1.8.0 B09 · 결정 R05 — 어드민 목 maskAccountNumber · 사용자 웹 목과 같은 꼴) ──

/** 계좌 번호 가림 — 끝 4자리만 숫자 · 앞 숫자는 * · 하이픈 자리 그대로(111-222222-33333 → ***-******-*3333 — 길이가 같아 화면 칸이 흔들리지 않는다). 이미 가린 값은 그대로 */
export function maskAccountNumber(n: string): string {
  let keep = 4
  return [...n]
    .reverse()
    .map((c) => (/[0-9]/.test(c) ? (keep-- > 0 ? c : "*") : c))
    .reverse()
    .join("")
}

/** 응답의 환불 계좌(RefundAccount) — full이 거짓이면 번호를 가린다. 저장한 값이 이미 가린 것이면(환불을 마침) 늘 masked */
export function refundAccountView(
  acc: { bank: string; number: string; holder: string } | null,
  full: boolean
) {
  if (!acc) return null
  const show = full && !acc.number.includes("*")
  return {
    bank: acc.bank,
    number: show ? acc.number : maskAccountNumber(acc.number),
    holder: acc.holder,
    masked: !show,
  }
}

/** 전화 꼴(1.10.0 PhoneInput · 결정 ⑮ — 0으로 시작 · 숫자 9-11자리 · 하이픈 자유 · 합본 R06 · C 처음-01 · 단골-10). 요청에만 건다(옛 값 · 얼린 주문 배송지는 그대로) */
export const PHONE_RE = /^0[0-9]{1,2}-?[0-9]{3,4}-?[0-9]{4}$/
export const isPhone = (v: unknown): v is string =>
  typeof v === "string" && PHONE_RE.test(v.trim())

/** 은행 고르기 목록(1.10.0 · 왕복-21 · 결정 ⑭ — 시중 은행 이름 · 백엔드 상수 · GET /settings banks) */
export const BANKS = [
  "국민은행",
  "신한은행",
  "우리은행",
  "하나은행",
  "농협은행",
  "기업은행",
  "SC제일은행",
  "씨티은행",
  "카카오뱅크",
  "케이뱅크",
  "토스뱅크",
  "iM뱅크",
  "부산은행",
  "경남은행",
  "광주은행",
  "전북은행",
  "제주은행",
  "수협은행",
  "산업은행",
  "새마을금고",
  "신협",
  "우체국",
] as const
/** 은행 칸 — 목록 안 이름 또는 「기타: 은행 이름」(30자까지 · 새 입력에만 건다 — 시드 · 옛 값은 그대로) */
export const isBank = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 30 &&
  ((BANKS as readonly string[]).includes(v) || /^기타: \S.*$/.test(v))
