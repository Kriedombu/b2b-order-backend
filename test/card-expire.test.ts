// 카드 입금 대기 주문을 취소하기 전 결제 대행사 조회(계약 1.8.0 B06 · 결정 12-3) — 가짜 토스 서버로 잰다. 실제 토스를 부르지 않는다
// 입금 기한 작업: 승인됨 → 결제 완료로 맞추고 취소하지 않음 · 승인 없음 → 자동 취소(전과 같음) · 조회 실패 · 금액 다름 → 이번 차례는 건너뜀(다음 차례)
// 거래처 바로 취소: 승인됨 → 결제 대행사 전액 취소 뒤 취소(변경안 3절 권고) · 승인 없음 → 취소 · 조회 · 취소가 답하지 않음 → 취소하지 않고 502 PG_UNAVAILABLE(기억하지 않음 · 1.9.0) · 취소를 받지 않음 · 우리 설정 잘못 → 500
import assert from "node:assert/strict"
import { type IncomingMessage, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { after, beforeEach, test } from "node:test"

import { H, SHIP } from "./shop-helpers.ts"

type Reply = { status: number; body: object }
const seen: { method: string; path: string; idem: string }[] = []
/** 조회(GET)의 답 · 취소(POST)의 답 */
let lookup: Reply = { status: 404, body: { code: "NOT_FOUND_PAYMENT" } }
let cancel: Reply = { status: 200, body: { status: "CANCELED" } }
const fake = createServer((req: IncomingMessage, res) => {
  req.resume()
  req.on("end", () => {
    seen.push({
      method: req.method ?? "",
      path: req.url ?? "",
      idem: String(req.headers["idempotency-key"] ?? ""),
    })
    const r = req.method === "GET" ? lookup : cancel
    res.writeHead(r.status, { "content-type": "application/json" })
    res.end(JSON.stringify(r.body))
  })
})
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r))
after(() => fake.close())
process.env.TOSS_API_BASE = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
process.env.TOSS_SECRET_KEY = "test_sk_fake_for_tests"

const { useShop } = await import("./shop-helpers.ts")
const { call, reset, sql, agreed } = await useShop()
beforeEach(async () => {
  await reset()
  seen.length = 0
  lookup = { status: 404, body: { code: "NOT_FOUND_PAYMENT" } }
  cancel = { status: 200, body: { status: "CANCELED" } }
})

/** 한빛 카드 주문 하나(입금 대기) */
async function cardOrder() {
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
  return o.body as {
    id: string
    number: string
    total: number
    lines: { productId: string; quantity: number }[]
  }
}
const approved = (o: { number: string }, amount: number): Reply => ({
  status: 200,
  body: {
    paymentKey: "pk_lost_1",
    orderId: o.number,
    status: "DONE",
    totalAmount: amount,
    approvedAt: "2026-11-08T10:15:30+09:00",
  },
})
const row = async (id: string) =>
  (
    await sql<
      {
        status: string
        pay_status: string
        pay_key: string | null
        paid_at: Date | null
      }[]
    >`select status, pay_status, pay_key, paid_at from orders where id = ${id}`
  )[0]!
const stockOf = async (id: string) =>
  (
    await sql<
      { stock_qty: number }[]
    >`select stock_qty from products where id = ${id}`
  )[0]!.stock_qty
const run = () => call(null, "POST", "/api/review/jobs/expire-transfers")
const lookedUp = (o: { number: string }) =>
  seen.filter(
    (s) => s.method === "GET" && s.path === `/v1/payments/orders/${o.number}`
  ).length

test("입금 기한 작업 — 카드 주문이 결제 대행사에 승인돼 있으면(승인 유실) 취소하지 않고 결제 완료로 맞춘다 · 재고는 그대로 · 결제 키 남김", async () => {
  const o = await cardOrder()
  const line = o.lines[0]!
  const stock = await stockOf(line.productId)
  await call(null, "POST", "/api/review/clock", { shiftDays: 5 })
  lookup = approved(o, o.total)
  await run()
  assert.equal(lookedUp(o), 1)
  const r = await row(o.id)
  assert.deepEqual(
    [r.status, r.pay_status, r.pay_key, r.paid_at?.toISOString()],
    ["paid", "paid", "pk_lost_1", "2026-11-08T01:15:30.000Z"]
  )
  assert.equal(await stockOf(line.productId), stock)
})

test("입금 기한 작업 — 승인 없음(404)이면 전과 같이 자동 취소 · 재고 되돌림", async () => {
  const o = await cardOrder()
  const line = o.lines[0]!
  const stock = await stockOf(line.productId)
  await call(null, "POST", "/api/review/clock", { shiftDays: 5 })
  await run()
  assert.equal(lookedUp(o), 1)
  assert.deepEqual(
    [(await row(o.id)).status, (await row(o.id)).pay_status],
    ["auto_canceled", "canceled"]
  )
  assert.equal(await stockOf(line.productId), stock + line.quantity)
})

test("입금 기한 작업 — 조회 실패(5xx)면 이번 차례는 취소하지 않고 남긴다(무통장은 그대로 취소) → 다음 차례에 승인 없음이면 취소", async () => {
  const o = await cardOrder()
  await call(null, "POST", "/api/review/clock", { shiftDays: 5 })
  lookup = { status: 503, body: { code: "PROVIDER_ERROR", message: "x" } }
  const first = await run()
  assert.equal(first.status, 200)
  assert.equal((await row(o.id)).status, "awaiting_payment")
  assert.equal((await row("or-02")).status, "auto_canceled")
  lookup = { status: 404, body: { code: "NOT_FOUND_PAYMENT" } }
  await run()
  assert.equal((await row(o.id)).status, "auto_canceled")
})

test("입금 기한 작업 — 승인 금액이 주문 합계와 다르면 맞추지도 취소하지도 않는다(사람 확인 — 운영 로그 ERROR)", async () => {
  const o = await cardOrder()
  await call(null, "POST", "/api/review/clock", { shiftDays: 5 })
  lookup = approved(o, o.total + 1000)
  await run()
  const r = await row(o.id)
  assert.deepEqual([r.status, r.pay_status], ["awaiting_payment", "pending"])
})

test("거래처 바로 취소(카드 · 입금 대기) — 승인 없음이면 취소 · 승인됨이면 결제 대행사 전액 취소(멱등 키 cancel-<주문>) 뒤 취소", async () => {
  const a = await cardOrder()
  const r1 = await call(H, "POST", `/api/orders/${a.id}/cancel`)
  assert.equal(r1.status, 200)
  assert.equal(r1.body.status, "canceled")
  assert.equal(lookedUp(a), 1)
  assert.equal(seen.filter((s) => s.method === "POST").length, 0)

  await reset() // 장바구니를 다시 채운다(주문이 장바구니를 비운다)
  const b = await cardOrder()
  lookup = approved(b, b.total)
  seen.length = 0
  const r2 = await call(H, "POST", `/api/orders/${b.id}/cancel`)
  assert.equal(r2.status, 200)
  assert.deepEqual(
    [r2.body.status, r2.body.payment.status],
    ["canceled", "canceled"]
  )
  assert.deepEqual(
    seen.map((s) => [s.method, s.path, s.idem]),
    [
      ["GET", `/v1/payments/orders/${b.number}`, ""],
      ["POST", "/v1/payments/pk_lost_1/cancel", `cancel-${b.id}`],
    ]
  )
})

test("거래처 바로 취소 — 조회가 답하지 않으면 502 PG_UNAVAILABLE(주문 · 재고 그대로) · 기억하지 않음: 같은 키로 다시 보내면 다시 조회해 취소(계약 1.9.0)", async () => {
  const o = await cardOrder()
  const line = o.lines[0]!
  const stock = await stockOf(line.productId)
  lookup = { status: 500, body: { code: "COMMON_ERROR", message: "x" } }
  const down = await call(
    H,
    "POST",
    `/api/orders/${o.id}/cancel`,
    undefined,
    "K-1"
  )
  assert.equal(down.status, 502)
  assert.equal(down.body.code, "PG_UNAVAILABLE")
  assert.equal(down.body.type, "/problems/order-action-rejected")
  assert.match(down.type, /problem\+json/)
  assert.equal((await row(o.id)).status, "awaiting_payment")
  assert.equal(await stockOf(line.productId), stock)
  // 아직 답하지 않음 — 같은 키로 다시 → 다시 조회하고 다시 502
  seen.length = 0
  const again = await call(
    H,
    "POST",
    `/api/orders/${o.id}/cancel`,
    undefined,
    "K-1"
  )
  assert.equal(again.status, 502)
  assert.equal(lookedUp(o), 1)
  // 결제 대행사가 살아남(승인 없음) — 같은 키로 다시 → 취소됨
  lookup = { status: 404, body: { code: "NOT_FOUND_PAYMENT" } }
  const ok = await call(
    H,
    "POST",
    `/api/orders/${o.id}/cancel`,
    undefined,
    "K-1"
  )
  assert.equal(ok.status, 200)
  assert.equal(ok.body.status, "canceled")
  assert.equal(await stockOf(line.productId), stock + line.quantity)
})

test("거래처 바로 취소 — 승인됨인데 결제 대행사 취소가 답하지 않으면 502 · 받지 않으면 500(결정 9절 1) · 틀린 키(조회 setup)면 500 — 모두 주문 그대로", async () => {
  const o = await cardOrder()
  lookup = approved(o, o.total)
  cancel = { status: 503, body: { code: "PROVIDER_ERROR", message: "x" } }
  const down = await call(H, "POST", `/api/orders/${o.id}/cancel`)
  assert.equal(down.status, 502)
  assert.equal(down.body.code, "PG_UNAVAILABLE")
  assert.equal((await row(o.id)).status, "awaiting_payment")
  cancel = {
    status: 403,
    body: { code: "NOT_CANCELABLE_PAYMENT", message: "x" },
  }
  const refused = await call(H, "POST", `/api/orders/${o.id}/cancel`)
  assert.equal(refused.status, 500)
  assert.equal(refused.body.code, "INTERNAL")
  assert.equal((await row(o.id)).status, "awaiting_payment")
  lookup = { status: 401, body: { code: "UNAUTHORIZED_KEY", message: "x" } }
  const setup = await call(H, "POST", `/api/orders/${o.id}/cancel`)
  assert.equal(setup.status, 500)
  assert.equal((await row(o.id)).status, "awaiting_payment")
})
