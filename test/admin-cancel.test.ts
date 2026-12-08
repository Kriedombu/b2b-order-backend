// 담당자 주문 취소(계약 1.8.0 Q09 · 결정 12-4 최고 관리자만) — 가짜 토스 서버로 잰다. 실제 토스를 부르지 않는다
// 결제 상태별: 무통장 입금 대기 → 결제 취소 · 무통장 결제 완료 → 환불 대기(환불 계좌 필수) · 카드 입금 대기 → 조회해 승인 있으면 전액 취소 · 카드 결제 완료 → 전액 취소
// 거절: 운영자 403 · 취소 요청 중 · 출고 뒤 · 끝난 주문 409 TRANSITION_NOT_ALLOWED · from 다름 409 STATUS_CHANGED · 사유 422 · 결제 대행사 거절 409 · 장애 502
import assert from "node:assert/strict"
import { type IncomingMessage, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { after, beforeEach, test } from "node:test"

import { H, SHIP, adminCaller } from "./shop-helpers.ts"

type Reply = { status: number; body: object }
const seen: { method: string; path: string; idem: string }[] = []
let lookup: Reply = { status: 404, body: { code: "NOT_FOUND_PAYMENT" } }
let cancel: Reply = { status: 200, body: { status: "CANCELED" } }
const fake = createServer((req: IncomingMessage, res) => {
  req.resume()
  req.on("end", () => {
    const path = req.url ?? ""
    seen.push({
      method: req.method ?? "",
      path,
      idem: String(req.headers["idempotency-key"] ?? ""),
    })
    const r =
      req.method === "GET"
        ? lookup
        : path === "/v1/payments/confirm"
          ? { status: 200, body: { status: "DONE" } }
          : cancel
    res.writeHead(r.status, { "content-type": "application/json" })
    res.end(JSON.stringify(r.body))
  })
})
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r))
after(() => fake.close())
process.env.TOSS_API_BASE = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
process.env.TOSS_SECRET_KEY = "test_sk_fake_for_tests"

const { useShop } = await import("./shop-helpers.ts")
const { app, call, reset, sql, agreed } = await useShop()
const admin = adminCaller(app)
const operator = adminCaller(app, "operator@example.com")
beforeEach(async () => {
  await reset()
  seen.length = 0
  lookup = { status: 404, body: { code: "NOT_FOUND_PAYMENT" } }
  cancel = { status: 200, body: { status: "CANCELED" } }
})

const REFUND = {
  bank: "국민은행",
  number: "111-222222-33333",
  holder: "한빛물산",
}
const cancelOrder = (id: string, body: unknown, key: string, as = admin) =>
  as(`/orders/${id}/cancel`, body, key)
const row = async (id: string) =>
  (
    await sql<
      { status: string; pay_status: string; claim_by: string }[]
    >`select status, pay_status, claim_by from orders where id = ${id}`
  )[0]!
const stockOf = async (id: string) =>
  (
    await sql<
      { stock_qty: number }[]
    >`select stock_qty from products where id = ${id}`
  )[0]!.stock_qty

/** 한빛 카드 주문 하나 — paid면 결제 키로 승인까지 */
async function cardOrder(paid: boolean) {
  await call(H, "POST", "/api/cart/lines/ml-0310/remove")
  await call(H, "POST", "/api/cart/lines/tp-0299/remove")
  const cart = (await call(H, "GET", "/api/cart")).body
  const o = await call(H, "POST", "/api/orders", {
    source: { kind: "cart" },
    expectedLines: cart.lines.map(
      (l: {
        product: { id: string; price: { packPrice: number } | null }
        quantity: number
      }) => ({
        productId: l.product.id,
        quantity: l.quantity,
        packPrice: l.product.price?.packPrice ?? 0,
      })
    ),
    shipping: SHIP,
    payMethod: "card",
    agreements: await agreed(),
    expectedTotal: cart.totals.total,
  })
  assert.equal(o.status, 201)
  if (paid) {
    const c = await call(
      H,
      "POST",
      `/api/orders/${o.body.id}/payments/confirm`,
      {
        result: "success",
        paymentKey: "pk_staff",
        amount: o.body.total,
      }
    )
    assert.equal(c.body.payment.status, "paid")
  }
  seen.length = 0
  return o.body as { id: string; number: string; total: number }
}

test("권한 · 동작 — 최고 관리자만 cancel_order(맨 끝) · 운영자는 동작에 없고 부르면 403", async () => {
  const actions = async (id: string, as = admin) =>
    (await as(`/orders/${id}`)).body.actions as string[]
  assert.deepEqual(await actions("or-01"), ["confirm_transfer", "cancel_order"])
  assert.deepEqual(await actions("or-03"), ["confirm_card", "cancel_order"])
  assert.deepEqual(await actions("or-04"), [
    "prepare",
    "revert_transfer",
    "cancel_order",
  ])
  assert.deepEqual(await actions("or-05"), [
    "ship",
    "revert_prepare",
    "cancel_order",
  ])
  // 1.10.0 — 요청 거절(reject_claim)이 더해짐(6-①)
  assert.deepEqual(await actions("or-10"), ["complete_cancel", "reject_claim"])
  assert.deepEqual(await actions("or-03", operator), ["confirm_card"])
  const no = await cancelOrder(
    "or-01",
    { from: "awaiting_payment", reason: "거래처 전화 요청" },
    "k-op",
    operator
  )
  assert.deepEqual([no.status, no.body.code], [403, "FORBIDDEN"])
  assert.equal((await row("or-01")).status, "awaiting_payment")
})

test("무통장 입금 대기(or-01) → 주문 · 결제 취소 · 재고 되돌림 · claim(requestedBy staff · 사유) · 메일 · 감사 기록", async () => {
  const stock = await stockOf("bx-0101")
  const r = await cancelOrder(
    "or-01",
    { from: "awaiting_payment", reason: "거래처 전화 요청" },
    "k-1"
  )
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(
    [r.body.status, r.body.payment.status, r.body.actions],
    ["canceled", "canceled", []]
  )
  assert.deepEqual(
    [
      r.body.claim.kind,
      r.body.claim.reason,
      r.body.claim.requestedBy,
      r.body.claim.refundAccount,
    ],
    ["cancel", "거래처 전화 요청", "staff", null]
  )
  assert.equal(await stockOf("bx-0101"), stock + 4)
  const mails = (await call(null, "GET", "/api/review/mails")).body as {
    subject: string
    body: string
  }[]
  assert.match(mails.at(-1)!.subject, /주문이 취소되었습니다/)
  assert.match(
    mails.at(-1)!.body,
    /담당자가 주문을 취소했습니다 — 사유: 거래처 전화 요청/
  )
  const audit = await admin("/audit?action=order.status&size=1")
  assert.match(audit.body.items[0].summary, /입금 대기 → 취소\(담당자\)/)
  // 거래처 화면 — 담당자 취소 표시 근거
  assert.equal(
    (await call(H, "GET", "/api/orders/or-01")).body.claim.requestedBy,
    "staff"
  )
  assert.equal(
    (await call(H, "GET", "/api/orders/or-10")).body.claim.requestedBy,
    "dealer"
  )
})

test("무통장 결제 완료(or-04) — 환불 계좌 없으면 422 refundAccount · 있으면 환불 대기(관리자 응답은 전체 번호 · 거래처는 가림) · 동작 complete_refund", async () => {
  const need = await cancelOrder(
    "or-04",
    { from: "paid", reason: "거래처 전화 요청" },
    "k-2a"
  )
  assert.deepEqual(
    [need.status, need.body.errors?.[0]?.field],
    [422, "refundAccount"]
  )
  const r = await cancelOrder(
    "or-04",
    { from: "paid", reason: "거래처 전화 요청", refundAccount: REFUND },
    "k-2b"
  )
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(
    [r.body.status, r.body.payment.status, r.body.actions],
    ["canceled", "refund_pending", ["complete_refund"]]
  )
  assert.deepEqual(r.body.claim.refundAccount, { ...REFUND, masked: false })
  const mine = (await call(H, "GET", "/api/orders/or-04")).body
  assert.equal(mine.claim.refundAccount.number, "***-******-*3333")
  assert.equal(seen.length, 0)
})

test("카드 결제 완료 — 결제 대행사 전액 취소(cancel-<주문>) 뒤 취소 · 받지 않음 409 PG_CANCEL_FAILED · 장애 502 · 둘 다 아무것도 바뀌지 않음", async () => {
  const o = await cardOrder(true)
  const body = { from: "paid", reason: "거래처 전화 요청" }
  cancel = {
    status: 403,
    body: { code: "NOT_CANCELABLE_PAYMENT", message: "x" },
  }
  const refused = await cancelOrder(o.id, body, "k-3")
  assert.deepEqual(
    [refused.status, refused.body.code, refused.body.orderStatus],
    [409, "PG_CANCEL_FAILED", "paid"]
  )
  cancel = { status: 500, body: { code: "COMMON_ERROR", message: "x" } }
  assert.equal((await cancelOrder(o.id, body, "k-3")).status, 502)
  assert.deepEqual(
    [(await row(o.id)).status, (await row(o.id)).pay_status],
    ["paid", "paid"]
  )
  cancel = { status: 200, body: { status: "CANCELED" } }
  const ok = await cancelOrder(o.id, body, "k-3")
  assert.deepEqual(
    [ok.status, ok.body.status, ok.body.payment.status],
    [200, "canceled", "canceled"]
  )
  assert.deepEqual(
    seen.map((s) => [s.method, s.path, s.idem]),
    Array.from({ length: 3 }, () => [
      "POST",
      "/v1/payments/pk_staff/cancel",
      `cancel-${o.id}`,
    ])
  )
})

test("카드 입금 대기 — 주문 번호로 조회: 승인 없음이면 그냥 취소 · 승인 있으면(승인 유실) 전액 취소 뒤 취소 · 조회 장애는 502(승인됐을 수 있어 취소하지 않음)", async () => {
  const a = await cardOrder(false)
  const body = { from: "awaiting_payment", reason: "결제 안 된 주문 정리" }
  lookup = { status: 500, body: { code: "COMMON_ERROR", message: "x" } }
  const down = await cancelOrder(a.id, body, "k-4")
  assert.deepEqual([down.status, down.body.code], [502, "PG_UNAVAILABLE"])
  assert.equal((await row(a.id)).status, "awaiting_payment")
  lookup = { status: 404, body: { code: "NOT_FOUND_PAYMENT" } }
  const none = await cancelOrder(a.id, body, "k-4")
  assert.deepEqual([none.status, none.body.payment.status], [200, "canceled"])
  assert.equal(seen.filter((s) => s.method === "POST").length, 0)

  await reset()
  const b = await cardOrder(false)
  lookup = {
    status: 200,
    body: {
      paymentKey: "pk_lost",
      orderId: b.number,
      status: "DONE",
      totalAmount: b.total,
      approvedAt: "2026-11-08T10:15:30+09:00",
    },
  }
  const lost = await cancelOrder(b.id, body, "k-5")
  assert.deepEqual([lost.status, lost.body.status], [200, "canceled"])
  assert.deepEqual(
    seen.map((s) => [s.method, s.path]),
    [
      ["GET", `/v1/payments/orders/${b.number}`],
      ["POST", "/v1/payments/pk_lost/cancel"],
    ]
  )
})

test("거절 — 취소 요청 중 · 출고 뒤 · 이미 취소 409 TRANSITION_NOT_ALLOWED · from 다름 409 STATUS_CHANGED · 사유 짧음 422 reason · from · 사유 꼴 400 · 없는 주문 404", async () => {
  const r = (reason = "거래처 전화 요청") => ({ reason })
  const t = async (id: string, from: string) =>
    (await cancelOrder(id, { from, ...r() }, `k-${id}`)).body.code
  assert.equal(await t("or-10", "cancel_requested"), "TRANSITION_NOT_ALLOWED")
  assert.equal(await t("or-06", "shipped"), "TRANSITION_NOT_ALLOWED")
  assert.equal(await t("or-08", "canceled"), "TRANSITION_NOT_ALLOWED")
  assert.equal(await t("or-03", "paid"), "STATUS_CHANGED")
  const short = await cancelOrder(
    "or-03",
    { from: "awaiting_payment", reason: "x" },
    "k-s"
  )
  assert.deepEqual(
    [short.status, short.body.errors?.[0]?.field],
    [422, "reason"]
  )
  assert.equal(
    (await cancelOrder("or-03", { reason: "거래처 전화 요청" }, "k-b1")).status,
    400
  )
  assert.equal(
    (await cancelOrder("or-03", { from: "awaiting_payment" }, "k-b2")).status,
    400
  )
  assert.equal(
    (await cancelOrder("or-nope", { from: "paid", ...r() }, "k-n")).status,
    404
  )
})

test("동시 — 거래처 취소 요청과 담당자 취소가 겹쳐도 하나만(주문 줄 잠금)", async () => {
  const [dealer, staff] = await Promise.all([
    call(H, "POST", "/api/orders/or-15/cancel-request", {
      reason: "주문 취소합니다",
      refundAccount: REFUND,
    }),
    cancelOrder(
      "or-15",
      { from: "paid", reason: "거래처 전화 요청", refundAccount: REFUND },
      "k-c"
    ),
  ])
  const oks = [dealer.status, staff.status].filter((s) => s === 200)
  assert.equal(oks.length, 1, `${dealer.status} ${staff.status}`)
  const after = await row("or-15")
  if (staff.status === 200) {
    assert.equal(dealer.body.code, "NOT_REQUESTABLE")
    assert.deepEqual([after.status, after.claim_by], ["canceled", "staff"])
  } else {
    assert.equal(staff.body.code, "STATUS_CHANGED")
    assert.deepEqual(
      [after.status, after.claim_by],
      ["cancel_requested", "dealer"]
    )
  }
})
