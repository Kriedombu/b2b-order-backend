// 카드 결제 확인(계약 1.8.0 B06 · R01) — 가짜 토스 서버(TOSS_API_BASE)로 잰다. 실제 토스를 부르지 않는다
// 결제 조회 GET /v1/payments/orders/{주문 번호}: 승인됨 → 결제 완료 · 승인 없음(404 · ABORTED) → 409 PG_NOT_APPROVED · 금액 다름 → 409 PG_AMOUNT_MISMATCH ·
// 결제 대행사 장애 → 502(기억하지 않음) · 우리 설정 잘못 → 500 · 검토 상태 흉내(pg_paid · pg_none · pg_mismatch · pg_down)
import assert from "node:assert/strict"
import { type IncomingMessage, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { after, beforeEach, test } from "node:test"

import { H, SHIP, adminCaller } from "./shop-helpers.ts"

type Seen = { method: string; path: string; auth: string; idem: string }
const seen: Seen[] = []
let reply: { status: number; body: object } = { status: 200, body: {} }
const fake = createServer((req: IncomingMessage, res) => {
  req.resume()
  req.on("end", () => {
    seen.push({
      method: req.method ?? "",
      path: req.url ?? "",
      auth: req.headers.authorization ?? "",
      idem: String(req.headers["idempotency-key"] ?? ""),
    })
    res.writeHead(reply.status, { "content-type": "application/json" })
    res.end(JSON.stringify(reply.body))
  })
})
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r))
after(() => fake.close())
process.env.TOSS_API_BASE = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
process.env.TOSS_SECRET_KEY = "test_sk_fake_for_tests"

const { useShop } = await import("./shop-helpers.ts")
const { app, call, reset, sql, agreed } = await useShop()
beforeEach(async () => {
  await reset()
  seen.length = 0
  reply = { status: 200, body: {} }
})

/** 한빛 카드 주문 하나(입금 대기 · 결제 대기) */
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
  return o.body as { id: string; number: string; total: number }
}
const done = (o: { number: string }, amount: number) => ({
  status: 200,
  body: {
    paymentKey: "pk_late_1",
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

const admin = adminCaller(app)
const confirmCard = (id: string, body: unknown, key: string, state?: string) =>
  admin(`/orders/${id}/confirm-card`, body, key, state)
const SEEN = { from: "awaiting_payment" }

test("카드 · 입금 대기 주문의 동작에 confirm_card", async () => {
  const o = await cardOrder()
  const d = await admin(`/orders/${o.id}`)
  assert.equal(d.status, 200)
  assert.ok((d.body.actions as string[]).includes("confirm_card"))
})

test("승인됨 · 금액 같음 — 주문 번호로 GET 조회(Basic 키 + 콜론 · 멱등 키 없음) → 결제 완료 · paidAt = 승인 시각 · 결제 키 남김 · 이력 · 메일 · 감사 기록", async () => {
  const o = await cardOrder()
  reply = done(o, o.total)
  const r = await confirmCard(o.id, SEEN, "k-1")
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(
    [r.body.status, r.body.payment.status, r.body.payment.failReason],
    ["paid", "paid", null]
  )
  assert.equal(r.body.payment.paidAt, "2026-11-08T01:15:30.000Z")
  assert.equal(r.body.history.at(-1).status, "paid")
  assert.deepEqual(
    seen.map((s) => [s.method, s.path, s.idem]),
    [["GET", `/v1/payments/orders/${o.number}`, ""]]
  )
  assert.equal(
    seen[0]!.auth,
    `Basic ${Buffer.from("test_sk_fake_for_tests:").toString("base64")}`
  )
  assert.equal((await row(o.id)).pay_key, "pk_late_1")
  const mails = (await call(null, "GET", "/api/review/mails")).body as {
    subject: string
  }[]
  assert.match(mails.at(-1)!.subject, /결제가 끝났습니다/)
  const audit = await admin("/audit?action=payment.confirm&size=1")
  assert.match(audit.body.items[0].summary, /카드 결제 확인/)
})

test("승인 없음 — 404 NOT_FOUND_PAYMENT → 409 PG_NOT_APPROVED(pgStatus null · 「결제 기록 없음」) · ABORTED → pgStatus ABORTED · 아무것도 바뀌지 않음", async () => {
  const o = await cardOrder()
  reply = {
    status: 404,
    body: {
      code: "NOT_FOUND_PAYMENT",
      message: "존재하지 않는 결제 정보 입니다.",
    },
  }
  const none = await confirmCard(o.id, SEEN, "k-n1")
  assert.deepEqual(
    [none.status, none.body.code, none.body.pgStatus],
    [409, "PG_NOT_APPROVED", null]
  )
  assert.match(none.body.detail, /결제 기록 없음/)
  assert.deepEqual(
    [none.body.orderStatus, none.body.paymentStatus],
    ["awaiting_payment", "pending"]
  )
  reply = { status: 200, body: { orderId: o.number, status: "ABORTED" } }
  const aborted = await confirmCard(o.id, SEEN, "k-n2")
  assert.deepEqual(
    [aborted.status, aborted.body.code, aborted.body.pgStatus],
    [409, "PG_NOT_APPROVED", "ABORTED"]
  )
  assert.match(aborted.body.detail, /승인 실패/)
  const r = await row(o.id)
  assert.deepEqual(
    [r.status, r.pay_status, r.pay_key],
    ["awaiting_payment", "pending", null]
  )
})

test("승인 금액 다름 — 409 PG_AMOUNT_MISMATCH(pgStatus DONE) · 바뀌지 않음", async () => {
  const o = await cardOrder()
  reply = done(o, o.total + 1000)
  const r = await confirmCard(o.id, SEEN, "k-m")
  assert.deepEqual(
    [r.status, r.body.code, r.body.pgStatus],
    [409, "PG_AMOUNT_MISMATCH", "DONE"]
  )
  assert.equal((await row(o.id)).pay_status, "pending")
})

test("결제 대행사 장애(5xx) — 502 PG_UNAVAILABLE · 바뀌지 않음 · 기억하지 않아 같은 키로 다시 누르면 다시 묻는다 → 200 / 틀린 키(401)는 500", async () => {
  const o = await cardOrder()
  reply = {
    status: 500,
    body: { code: "FAILED_INTERNAL_SYSTEM_PROCESSING", message: "x" },
  }
  const down = await confirmCard(o.id, SEEN, "k-d")
  assert.deepEqual([down.status, down.body.code], [502, "PG_UNAVAILABLE"])
  assert.equal((await row(o.id)).status, "awaiting_payment")
  reply = { status: 401, body: { code: "UNAUTHORIZED_KEY", message: "x" } }
  assert.equal((await confirmCard(o.id, SEEN, "k-s")).status, 500)
  reply = done(o, o.total)
  const again = await confirmCard(o.id, SEEN, "k-d")
  assert.equal(again.status, 200)
  assert.equal(seen.length, 3)
})

test("판정 차례 — from 없음 400 · 없는 주문 404 · from 다름 409 STATUS_CHANGED · 무통장 409 TRANSITION_NOT_ALLOWED(결제 대행사를 부르지 않음)", async () => {
  const o = await cardOrder()
  assert.equal((await confirmCard(o.id, {}, "k-b")).status, 400)
  assert.equal((await confirmCard("or-nope", SEEN, "k-404")).status, 404)
  const stale = await confirmCard(o.id, { from: "paid" }, "k-st")
  assert.deepEqual([stale.status, stale.body.code], [409, "STATUS_CHANGED"])
  const transfer = await confirmCard("or-01", SEEN, "k-t")
  assert.deepEqual(
    [transfer.status, transfer.body.code],
    [409, "TRANSITION_NOT_ALLOWED"]
  )
  assert.equal(seen.length, 0)
})

test("검토 상태 흉내(검토 모드) — pg_none 409 ABORTED · pg_mismatch 409 · pg_down 502 · pg_paid 200 결제 완료(결제 대행사를 부르지 않음)", async () => {
  const o = await cardOrder()
  const n = await confirmCard(o.id, SEEN, "k-r1", "pg_none")
  assert.deepEqual([n.status, n.body.pgStatus], [409, "ABORTED"])
  assert.equal(
    (await confirmCard(o.id, SEEN, "k-r2", "pg_mismatch")).body.code,
    "PG_AMOUNT_MISMATCH"
  )
  assert.equal((await confirmCard(o.id, SEEN, "k-r3", "pg_down")).status, 502)
  const p = await confirmCard(o.id, SEEN, "k-r4", "pg_paid")
  assert.deepEqual([p.status, p.body.payment.status], [200, "paid"])
  assert.equal(seen.length, 0)
})
