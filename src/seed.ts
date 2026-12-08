// 시드 — 사용자 웹 레포 목 데이터의 바이트 사본(db/seed/data.json · pnpm check:copies)을 DB에 넣는다. id까지 같다(목 데이터 = 시드)
// 시각은 「넣는 때(t0)부터 며칠」(음수가 과거) — 사용자 웹 목 lib/mock/store.ts initial()과 같은 셈(번호 · 결제 기한 · 견적 유효기한)
// 시험 약속 「처음으로」(testReset)와 pnpm db:seed가 이것을 부른다 — 한 트랜잭션에서 비우고 넣는다. 세션은 지우지 않는다(목과 같게)
// 처음으로 돌리면 올린 파일 · 재설정 토큰 · 로그인 실패 · 쪽 크기 상한도 지운다(목 initial()과 같다) — 세션만 남는다
import { existsSync, readFileSync } from "node:fs"

import type { Sql, TransactionSql } from "postgres"

import { DAY, endOfKstDay, kstYymmdd } from "./clock.ts"
import { hashPassword } from "./password.ts"
import { lineSnapshot, maskAccountNumber, totalsOf } from "./shop/rules.ts"
import {
  getStore,
  type ImageFiles,
  type ImageStore,
  objectName,
} from "./storage.ts"

export const SEED_FILE = new URL("../db/seed/data.json", import.meta.url)
/** 견본 그림 — 사용자 웹 public/mock-images의 바이트 사본(p/<키>/<크기>.jpg · pnpm check:copies) */
export const SEED_IMAGES = new URL("../db/seed/images/", import.meta.url)

type Fixture = {
  settings: {
    transferDeadlineDays: number
    depositAccount: { bank: string; number: string; holder: string }
    returnPeriodDays: number
    quoteValidDays: number
    vatRate: number
    documents: { doc: string; version: string; title: string }[]
  }
  grades: {
    id: string
    name: string
    permissions: { quote: boolean; card: boolean; transfer: boolean }
  }[]
  categories: { id: string; name: string; icon: string }[]
  accounts: {
    id: string
    email: string
    status: string
    rejectReason: string | null
    grade: string | null
    company: {
      name: string
      bizNo: string
      ceo: string
      address: string
      phone: string
      /** 우편번호(1.10.0 · 정책 ⑪) — 없는 계정도 있다 */
      zip?: string | null
    }
    manager: { name: string; phone: string; email: string }
    /** 정지(1.10.0 · 8-①) — 사유 · 며칠 전 */
    suspension?: { reason: string; at: number } | null
    discountRate: number
    offer: { all: true; except: string[] } | { categories: string[] }
    contractPrices: Record<string, number>
    short: string
    story: string
  }[]
  products: {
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
    /** 사진 키(자리 순) · 없으면 0장 */
    images?: string[]
    /** 대표 사진 키(1.5.0 — images 안의 키) · 사진이 없으면 null */
    cover?: string | null
    /** 공개 대상(1.10.0 · 요청서 2) — 없으면 모두 */
    audience?: "all" | "selected"
    audienceAccountIds?: string[]
  }[]
  orders: {
    id: string
    accountId: string
    status: string
    at: number
    lines: {
      productId: string
      sku: string
      name: string
      spec: string
      pack: { per: number; unit: string }
      packPrice: number
      quantity: number
      lineTotal: number
      returnable: boolean
    }[]
    totals: { subtotal: number; vat: number; shipping: number; total: number }
    shipping: {
      receiver: string
      phone: string
      zip: string
      address: string
      detail: string | null
    }
    memo: string | null
    priceSource: string
    quoteId: string | null
    payment: {
      method: string
      status: string
      paidAt: number | null
      failReason: string | null
    }
    shipment: { carrier: string; trackingNo: string; at: number } | null
    claim: {
      kind: string
      reason: string
      refundAccount: { bank: string; number: string; holder: string } | null
      at: number
    } | null
    history: [string, number][]
    agreements: { doc: string; version: string }[]
  }[]
  quotes: {
    id: string
    accountId: string
    status: string
    at: number
    memo: string | null
    validUntil: number | null
    orderId: string | null
    lines: {
      productId: string
      quantity: number
      quotedPackPrice: number | null
    }[]
    /** 1.10.0 — 담당자 답 · 거절 사유 · 차수 · 마지막 견적서 보낸 날 · 앞 판 합계(왕복-16 · 9-① · 9-②) */
    reply?: string | null
    rejectReason?: string | null
    revision?: number
    offered?: number | null
    previousTotal?: number | null
  }[]
  carts: Record<
    string,
    { productId: string; quantity: number; pricedAt: number | null }[]
  >
  quoteBaskets: Record<string, { productId: string; quantity: number }[]>
  taxInfos: Record<
    string,
    {
      companyName: string
      bizNo: string
      ceo: string
      businessType: string
      businessItem: string
      email: string
    }
  >
  signups: Record<
    string,
    {
      appliedAt: number
      bizCert: { name: string; size: number; contentType: string }
      previousRejectReason: string | null
    }
  >
  banners: {
    id: string
    title: string
    sub: string | null
    href: string
    visible: boolean
  }[]
  notices: {
    id: string
    title: string
    body: string
    at: number
    pinned: boolean
  }[]
  faqs: { id: string; category: string; question: string; answer: string }[]
  inquiries: {
    id: string
    accountId: string
    subject: string
    body: string
    productId: string | null
    orderId: string | null
    at: number
    answer: string | null
    answeredAt: number | null
    answerEditedAt: number | null
  }[]
}

/** 택배사 → 조회 페이지(A15 — 연동 없이 링크만) — 사용자 웹 목 lib/mock/store.ts CARRIERS와 같다 */
export const CARRIERS: Record<string, string> = {
  CJ대한통운: "https://www.cjlogistics.com",
  한진택배: "https://www.hanjin.com",
  롯데택배: "https://www.lotteglogis.com",
  우체국택배: "https://service.epost.go.kr",
}

/** 목 계정의 비밀번호(사용자 웹 목 MOCK_PASSWORD) — 시험용. 해시는 프로세스마다 한 번 만든다(리셋마다 scrypt를 돌리지 않게) */
export const SEED_PASSWORD = "test1234"
let seedHash: Promise<string> | null = null
/** 배포 DB에 넣는 견본 거래처의 비밀번호 칸 — 해시 꼴이 아니라 어떤 입력으로도 맞지 않는다(verifyPassword false · 공개 주소에서 test1234로 로그인되면 안 된다 — 관리자의 sample과 같은 뜻) */
export const LOCKED_PASSWORD = "locked"

/** 견적서 판들(quotes.offers) — 마지막 판 = 목 견적 줄 단가. 차수가 2 이상이면 앞 판을 만든다:
 *  앞 판 합계(previousTotal)가 되게 첫 줄 단가만 바꾼 판(백엔드는 앞 판 줄로 합계를 다시 센다 — 목은 합계를 그대로 든다) */
function offersOf(
  q: Fixture["quotes"][number],
  vatRate: number,
  t0: number
): {
  sentAt: string | null
  sentBy: null
  validUntil: string
  lines: { productId: string; quotedPackPrice: number }[]
}[] {
  if (q.validUntil == null || q.lines.some((l) => l.quotedPackPrice == null))
    return []
  const validUntil = new Date(
    endOfKstDay(t0 + q.validUntil * DAY, 0)
  ).toISOString()
  const sentAt =
    q.offered == null ? null : new Date(t0 + q.offered * DAY).toISOString()
  const last = {
    sentAt,
    sentBy: null,
    validUntil,
    lines: q.lines.map((l) => ({
      productId: l.productId,
      quotedPackPrice: l.quotedPackPrice as number,
    })),
  }
  const revision = Math.max(1, q.revision ?? 1)
  if (revision === 1 || q.previousTotal == null)
    return Array.from({ length: revision }, () => last)
  // 앞 판 공급가 합계 — 부가세를 더해 previousTotal이 되는 값
  const guess = Math.floor(q.previousTotal / (1 + vatRate))
  const subtotal = [0, 1, -1, 2, -2, 3, -3]
    .map((d) => guess + d)
    .find(
      (sub) =>
        totalsOf([{ packPrice: sub, quantity: 1 }], vatRate).total ===
        q.previousTotal
    )
  const first = q.lines[0]!
  const now = q.lines.reduce(
    (a, l) => a + (l.quotedPackPrice as number) * l.quantity,
    0
  )
  const diff = subtotal == null ? NaN : subtotal - now
  if (!Number.isInteger(diff / first.quantity))
    throw new Error(
      `시드 견적 ${q.id} — 앞 판 합계 ${q.previousTotal}를 첫 줄 단가로 맞출 수 없다(목 데이터를 확인)`
    )
  const prev = {
    ...last,
    sentAt: null,
    lines: last.lines.map((l, i) =>
      i === 0
        ? { ...l, quotedPackPrice: l.quotedPackPrice + diff / first.quantity }
        : l
    ),
  }
  return [...Array.from({ length: revision - 1 }, () => prev), last]
}

/** 전환된 견적의 전환 시각 = 그 주문의 접수 시각 */
function convertedAt(
  q: Fixture["quotes"][number],
  orders: Fixture["orders"],
  t0: number
): Date | null {
  if (q.status !== "converted" || !q.orderId) return null
  const o = orders.find((x) => x.id === q.orderId)
  return o ? new Date(t0 + o.at * DAY) : null
}

/** 목 데이터 id 끝 숫자의 가장 큰 값 + 1(사용자 웹 목 nextSeq — or-21이 있어 수로 세면 겹친다) */
const nextSeq = (rows: { id: string }[]) =>
  Math.max(0, ...rows.map((r) => Number(/(\d+)$/.exec(r.id)?.[1] ?? 0))) + 1

export function readFixture(): Fixture {
  return JSON.parse(readFileSync(SEED_FILE, "utf8")) as Fixture
}

/** 리셋이 비우는 표 — 자식 먼저(외래 키 순서). 세션 · 관리자 표는 남긴다 */
const SEED_TABLES = [
  "order_claims",
  "order_history",
  "order_lines",
  "orders",
  "quote_lines",
  "quotes",
  "cart_lines",
  "quote_basket_lines",
  "account_prices",
  "inquiries",
  "password_reset_tokens",
  "accounts",
  "product_images",
  "products",
  "categories",
  "grades",
  "app_settings",
  "idempotency_keys",
  "mail_outbox",
  "uploads",
  "image_delete_queue",
  "login_fails",
  "banners",
  "notices",
  "faqs",
] as const

/** 비우고 넣는다 — t0(ms)가 목 데이터 시각의 0일. 견본 그림은 커밋 뒤 저장소에 올린다(파일이 없는 키는 줄만 — 사용자 웹 목의 「불러오기 실패」 상태)
 *  리셋은 사진 줄을 큐 없이 지운다 — 검토 모드는 로컬 저장소만 쓴다(src/config.ts · 설계안 반박 R10) */
export async function seed(
  sql: Sql,
  t0: number,
  store: ImageStore = getStore(),
  opts: { lockAccounts?: boolean } = {}
): Promise<void> {
  await sql.begin((tx) => seedTx(tx, t0, opts))
  await putSeedImages(store)
}

/** 시드의 표 부분 — 부른 쪽 트랜잭션 안에서 비우고 넣는다(데모 되돌림이 관리자 시드 · 세션 지우기와 한 트랜잭션으로 부른다 — src/demo-reset.ts).
 *  견본 그림은 넣지 않는다 — 커밋 뒤 putSeedImages */
export async function seedTx(
  tx: TransactionSql,
  t0: number,
  opts: { lockAccounts?: boolean } = {}
): Promise<void> {
  const f = readFixture()
  seedHash ??= hashPassword(SEED_PASSWORD)
  const password = opts.lockAccounts ? LOCKED_PASSWORD : await seedHash
  const at = (days: number) => new Date(t0 + days * DAY)
  // TRUNCATE가 아니라 DELETE — TRUNCATE는 표마다 가장 센 잠금(ACCESS EXCLUSIVE)을 차례로 잡아, 리셋과 겹친 읽기 요청과 교착(deadlock detected)이 났다
  // (게이트가 리셋하는 동안 화면의 남은 요청 — 어드민 W5 간헐 500 · 실측 2026-10-26). DELETE는 읽기와 부딪히지 않는다. 자식 표부터(외래 키)
  // 자동 번호(seq · id)는 되돌리지 않는다 — 정렬에만 쓴다(넣은 차례 그대로). 번호를 보이는 것은 아래 setval로 맞춘다
  for (const table of SEED_TABLES) await tx.unsafe(`delete from ${table}`)
  await tx`update review_clock set fixed_ms = null, shift_ms = 0, page_size_cap = null, pg_down = false where id = 1`

  const s = f.settings
  await tx`
    insert into app_settings ${tx({
      id: 1,
      transfer_deadline_days: s.transferDeadlineDays,
      return_period_days: s.returnPeriodDays,
      quote_valid_days: s.quoteValidDays,
      vat_rate: s.vatRate,
      deposit_bank: s.depositAccount.bank,
      deposit_number: s.depositAccount.number,
      deposit_holder: s.depositAccount.holder,
      documents: tx.json(s.documents),
    })}`
  await tx`insert into grades ${tx(
    f.grades.map((g, i) => ({
      position: i + 1,
      id: g.id,
      name: g.name,
      can_quote: g.permissions.quote,
      can_card: g.permissions.card,
      can_transfer: g.permissions.transfer,
    }))
  )}`
  await tx`insert into categories ${tx(
    f.categories.map((c, i) => ({ ...c, position: i + 1 }))
  )}`
  await tx`insert into accounts ${tx(
    f.accounts.map((a) => ({
      id: a.id,
      email: a.email,
      status: a.status,
      reject_reason: a.rejectReason,
      grade_id: a.grade,
      company_name: a.company.name,
      biz_no: a.company.bizNo,
      ceo: a.company.ceo,
      address: a.company.address,
      phone: a.company.phone,
      zip: a.company.zip ?? null,
      suspend_reason: a.suspension?.reason ?? null,
      suspended_at: a.suspension ? at(a.suspension.at) : null,
      manager_name: a.manager.name,
      manager_phone: a.manager.phone,
      manager_email: a.manager.email,
      discount_rate: a.discountRate,
      offer_all: "all" in a.offer,
      offer_except: "all" in a.offer ? a.offer.except : [],
      offer_categories: "all" in a.offer ? [] : a.offer.categories,
      password_hash: password,
      review_short: a.short,
      review_story: a.story,
      applied_at: at(f.signups[a.id]?.appliedAt ?? 0),
      // 처음 신청일(1.10.0 F가-21 — Me.appliedAt) — 목에는 신청일 하나뿐이라 같은 값
      first_applied_at: at(f.signups[a.id]?.appliedAt ?? 0),
      biz_cert_file_id: null,
      biz_cert_name: f.signups[a.id]?.bizCert.name ?? null,
      biz_cert_size: f.signups[a.id]?.bizCert.size ?? null,
      biz_cert_type: f.signups[a.id]?.bizCert.contentType ?? null,
      previous_reject_reason: f.signups[a.id]?.previousRejectReason ?? null,
      agreements: tx.json([]),
      tax_info: f.taxInfos[a.id] ? tx.json(f.taxInfos[a.id]!) : null,
    }))
  )}`
  await tx`insert into products ${tx(
    f.products.map((p) => ({
      id: p.id,
      sku: p.sku,
      name: p.name,
      category_id: p.categoryId,
      spec: p.spec,
      material: p.material,
      description: p.description,
      pack_per: p.pack.per,
      pack_unit: p.pack.unit,
      moq: p.moq,
      step: p.step,
      list_price: p.listPrice,
      stock_qty: p.stockQty,
      low_stock: p.lowStock,
      is_new: p.isNew,
      is_pick: p.isPick,
      returnable: p.returnable,
      discontinued: p.discontinued,
      audience: p.audience ?? "all",
    }))
  )}`
  const audience = f.products.flatMap((p) =>
    p.audience === "selected"
      ? (p.audienceAccountIds ?? []).map((account_id) => ({
          product_id: p.id,
          account_id,
        }))
      : []
  )
  if (audience.length) await tx`insert into product_audience ${tx(audience)}`
  const images = f.products.flatMap((p) =>
    (p.images ?? []).map((key, i) => ({
      key,
      product_id: p.id,
      position: i + 1,
      cover: key === p.cover,
      created_by: "seed",
      created_at: at(0),
    }))
  )
  if (images.length) await tx`insert into product_images ${tx(images)}`
  const prices = f.accounts.flatMap((a) =>
    Object.entries(a.contractPrices).map(([product_id, pack_price]) => ({
      account_id: a.id,
      product_id,
      pack_price,
    }))
  )
  if (prices.length) await tx`insert into account_prices ${tx(prices)}`
  // 장바구니 · 견적함 — 목 데이터 순서대로 넣는다(seq가 담은 순서)
  for (const [account_id, lines] of Object.entries(f.carts))
    for (const l of lines)
      await tx`insert into cart_lines ${tx({
        account_id,
        product_id: l.productId,
        quantity: l.quantity,
        priced_at: l.pricedAt,
      })}`
  for (const [account_id, lines] of Object.entries(f.quoteBaskets))
    for (const l of lines)
      await tx`insert into quote_basket_lines ${tx({
        account_id,
        product_id: l.productId,
        quantity: l.quantity,
      })}`
  for (const [i, q] of f.quotes.entries()) {
    await tx`insert into quotes ${tx({
      id: q.id,
      number: `Q${kstYymmdd(t0 + q.at * DAY)}-${String(i + 1).padStart(3, "0")}`,
      account_id: q.accountId,
      status: q.status,
      requested_at: at(q.at),
      memo: q.memo,
      valid_until:
        q.validUntil == null
          ? null
          : new Date(endOfKstDay(t0 + q.validUntil * DAY, 0)),
      order_id: q.orderId,
      reply: q.reply ?? null,
      reject_reason: q.rejectReason ?? null,
      // 전환 시각(1.10.0 마-06) — 목에는 칸이 없어 전환 주문의 접수 시각(마이그레이션 0019가 옛 줄을 채운 규칙과 같다)
      converted_at: convertedAt(q, f.orders, t0),
      // 이미 보낸 견적서는 사람을 몰라 sentBy null(어드민 목 store.ts와 같다) · 보낸 때는 목 offered(1.10.0)
      offers: tx.json(offersOf(q, f.settings.vatRate, t0)),
    })}`
    await tx`insert into quote_lines ${tx(
      q.lines.map((l, n) => ({
        quote_id: q.id,
        line_no: n + 1,
        product_id: l.productId,
        // 요청 때 사본(1.12.0 · 가) — 시드는 시드 상품 값
        ...lineSnapshot(f.products.find((p) => p.id === l.productId)!),
        quantity: l.quantity,
        quoted_pack_price: l.quotedPackPrice,
      }))
    )}`
  }
  for (const [i, o] of f.orders.entries()) {
    const placed = t0 + o.at * DAY
    await tx`insert into orders ${tx({
      id: o.id,
      number: `${kstYymmdd(placed)}-${String(i + 1).padStart(4, "0")}`,
      account_id: o.accountId,
      status: o.status,
      placed_at: new Date(placed),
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
      pay_method: o.payment.method,
      pay_status: o.payment.status,
      paid_at: o.payment.paidAt == null ? null : at(o.payment.paidAt),
      fail_reason: o.payment.failReason,
      pay_deadline: new Date(endOfKstDay(placed, s.transferDeadlineDays)),
      ship_carrier: o.shipment?.carrier ?? null,
      ship_tracking_no: o.shipment?.trackingNo ?? null,
      ship_tracking_url: o.shipment
        ? (CARRIERS[o.shipment.carrier] ?? "")
        : null,
      shipped_at: o.shipment ? at(o.shipment.at) : null,
      claim_kind: o.claim?.kind ?? null,
      claim_reason: o.claim?.reason ?? null,
      // 환불을 마친 견본은 저장 값도 가린 꼴로(1.8.0 B09 — 환불 완료가 가리는 것과 같게 · db/seed/data.json은 사본이라 그대로)
      claim_refund_account: o.claim?.refundAccount
        ? tx.json(
            o.payment.status === "refunded"
              ? {
                  ...o.claim.refundAccount,
                  number: maskAccountNumber(o.claim.refundAccount.number),
                }
              : o.claim.refundAccount
          )
        : null,
      claim_requested_at: o.claim ? at(o.claim.at) : null,
      agreements: tx.json(
        o.agreements.map((g) => ({
          doc: g.doc,
          version: g.version,
          at: new Date(placed).toISOString(),
        }))
      ),
    })}`
    await tx`insert into order_lines ${tx(
      o.lines.map((l, n) => ({
        order_id: o.id,
        line_no: n + 1,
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
    await tx`insert into order_history ${tx(
      o.history.map(([status, d]) => ({
        order_id: o.id,
        status,
        at: at(d),
      }))
    )}`
  }
  // 요청 기록(1.10.0 — order_claims · 마이그레이션 0019와 같은 규칙): 요청 중이면 열린 요청(요청 전 상태는 이력의 요청 줄 앞 상태) · 끝났으면 done
  await tx`insert into order_claims (order_id, kind, reason, refund_account, requested_at, requested_by, prev_status, outcome, outcome_at)
    select o.id, o.claim_kind, coalesce(o.claim_reason, ''), o.claim_refund_account, o.claim_requested_at, o.claim_by,
      coalesce(
        (select h.status from order_history h where h.order_id = o.id
           and h.status not in ('cancel_requested', 'return_requested', 'canceled', 'returned', 'auto_canceled')
           order by h.id desc limit 1),
        case when o.claim_kind = 'return' then 'shipped' else 'paid' end),
      case when o.status in ('cancel_requested', 'return_requested') then null else 'done' end,
      case when o.status in ('cancel_requested', 'return_requested') then null else o.claim_requested_at end
    from orders o where o.claim_kind is not null and o.claim_requested_at is not null`
  await tx`insert into banners ${tx(
    f.banners.map((b, i) => ({ ...b, position: i + 1 }))
  )}`
  await tx`insert into notices ${tx(
    f.notices.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      published_at: at(n.at),
      pinned: n.pinned,
    }))
  )}`
  await tx`insert into faqs ${tx(
    f.faqs.map((q, i) => ({ ...q, position: i + 1 }))
  )}`
  await tx`insert into inquiries ${tx(
    f.inquiries.map((q) => ({
      id: q.id,
      account_id: q.accountId,
      subject: q.subject,
      body: q.body,
      product_id: q.productId,
      order_id: q.orderId,
      created_at: at(q.at),
      answer: q.answer,
      answered_at: q.answeredAt == null ? null : at(q.answeredAt),
      answer_edited_at: q.answerEditedAt == null ? null : at(q.answerEditedAt),
    }))
  )}`
  await tx`select setval('order_seq', ${nextSeq(f.orders)}, false)`
  // 새 가입 계정 번호는 목과 같게 「목 데이터 계정 수 + 1」(acc-new-5부터) · 올린 파일 up-1부터 · 문의는 id 다음
  await tx`select setval('account_seq', ${f.accounts.length + 1}, false)`
  await tx`select setval('upload_seq', 1, false)`
  await tx`select setval('inquiry_seq', ${nextSeq(f.inquiries)}, false)`
  await tx`select setval('quote_seq', ${nextSeq(f.quotes)}, false)`
}

/** 견본 사진 키(목 데이터 상품의 images) — 데모 되돌림이 이것이 아닌 파일을 지운다 */
export const seedImageKeys = (f: Fixture = readFixture()): Set<string> =>
  new Set(f.products.flatMap((p) => p.images ?? []))

/** 견본 그림을 저장소에 — 사본 폴더에 두 크기가 다 있는 키만 */
export async function putSeedImages(
  store: ImageStore,
  f: Fixture = readFixture()
) {
  for (const key of seedImageKeys(f)) {
    const small = new URL(objectName(key, "small"), SEED_IMAGES)
    const large = new URL(objectName(key, "large"), SEED_IMAGES)
    if (!existsSync(small) || !existsSync(large)) continue
    const files: ImageFiles = {
      small: readFileSync(small),
      large: readFileSync(large),
    }
    await store.put(key, files)
  }
}

/** 로컬 개발 DB(compose.yaml 계정)인가 — 아니면 배포 DB로 보고 견본 거래처를 잠근다 */
export const isLocalDb = (url: string) => {
  const u = new URL(url)
  return u.username === "app" && u.password === "app"
}

/** 시드는 업무 표를 모두 지운다 — CLI(pnpm db:seed)는 로컬 개발 DB 계정(compose.yaml app:app)이 아니면 멈춘다(운영 DB를 비우지 않게 · 견본 계정 test1234를 넣지 않게).
 *  다른 DB에 꼭 넣어야 하면 SEED_CONFIRM=<DB 이름>(주소의 마지막 칸)을 같이 준다. 값은 오류 글에 넣지 않는다(비밀번호가 실린다) */
export function seedRefusal(env: NodeJS.ProcessEnv): string | null {
  let url: URL
  try {
    url = new URL(env.DATABASE_URL ?? "")
  } catch {
    return "DATABASE_URL이 주소가 아니다(postgres://…)"
  }
  if (isLocalDb(url.toString())) return null
  const name = url.pathname.replace(/^\//, "")
  if (env.SEED_CONFIRM === name) return null
  return `로컬 개발 DB(compose.yaml 계정)가 아닌 DB「${name}」에 시드를 넣으려 한다 — 시드는 업무 표를 모두 지운다. 정말 그 DB면 SEED_CONFIRM=${name}을 같이 준다`
}

if (import.meta.main) {
  const refusal = seedRefusal(process.env)
  if (refusal) {
    console.error(refusal)
    process.exit(1)
  }
  const { sql } = await import("./db.ts")
  const lockAccounts = !isLocalDb(process.env.DATABASE_URL ?? "")
  await seed(sql, Date.now(), undefined, { lockAccounts })
  const { seedAdmin } = await import("./admin/seed.ts")
  await sql.begin((tx) => seedAdmin(tx))
  console.log(
    `시드 넣음 — db/seed/data.json(시각은 지금부터 며칠) · 견본 관리자 · 처음 감사 기록${lockAccounts ? " · 견본 거래처 로그인 잠금(배포 DB)" : ""}`
  )
  await sql.end()
}
