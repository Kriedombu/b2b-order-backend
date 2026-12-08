// A1 입금 기한 작업(UW-08 · A27 · A40) — 기한 지난 입금 대기만 자동 취소 · 재고 되돌림 · 메일 · 여럿이 동시에 돌아도 한 번
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, SHIP, useShop } from "./shop-helpers.ts"

const { call, reset, sql, agreed } = await useShop()
beforeEach(reset)

const DAY = 86_400_000
const run = () => call(null, "POST", "/api/review/jobs/expire-transfers")
const statusOf = async (id: string) =>
  (
    await sql<
      { status: string; pay_status: string }[]
    >`select status, pay_status from orders where id = ${id}`
  )[0]!
const stockOf = async (id: string) =>
  (
    await sql<
      { stock_qty: number }[]
    >`select stock_qty from products where id = ${id}`
  )[0]!.stock_qty

test("기한이 지난 or-02만 자동 취소(정상) · 기한 안의 or-01은 그대로(거절) · 재고 되돌림 · 메일 한 통", async () => {
  const before = await stockOf("bx-0101")
  const r = await run()
  assert.equal(r.status, 200)
  assert.equal(r.body.canceled, 1)
  assert.deepEqual(await statusOf("or-02"), {
    status: "auto_canceled",
    pay_status: "canceled",
  })
  assert.equal((await statusOf("or-01")).status, "awaiting_payment")
  const lines = await sql<
    { product_id: string; quantity: number }[]
  >`select product_id, quantity from order_lines where order_id = 'or-02'`
  const back = lines
    .filter((l) => l.product_id === "bx-0101")
    .reduce((a, l) => a + l.quantity, 0)
  assert.equal(await stockOf("bx-0101"), before + back)
  const mails = (await call(null, "GET", "/api/review/mails")).body
  assert.equal(mails.length, 1)
  assert.match(mails[0].subject, /입금 기한이 지나 주문이 취소되었습니다/)
  const history = (await call(H, "GET", "/api/orders/or-02")).body.history
  assert.equal(history.at(-1).status, "auto_canceled")
})

test("시계 +5일 → 오늘 낸 무통장 주문도 자동 취소 · 두 번째 실행은 0", async () => {
  await call(H, "POST", "/api/cart/lines/ml-0310/remove")
  await call(H, "POST", "/api/cart/lines/tp-0299/remove")
  const cart = (await call(H, "GET", "/api/cart")).body
  const total = cart.totals.total
  const o = await call(H, "POST", "/api/orders", {
    source: { kind: "cart" },
    // 주문서가 본 줄(1.7.0 expectedLines)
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
    payMethod: "transfer",
    agreements: await agreed(),
    expectedTotal: total,
  })
  assert.equal(o.status, 201)
  await call(null, "POST", "/api/review/clock", { shiftDays: 5 })
  const first = await run()
  assert.ok(first.body.canceled >= 2)
  assert.equal((await statusOf(o.body.id)).status, "auto_canceled")
  assert.equal((await run()).body.canceled, 0)
})

test("둘이 겹쳐 돌아도 한 번만 — 권고 잠금(다른 쪽은 기다리지 않고 0) · 그 밑에 주문 줄 잠금", async () => {
  // 그냥 둘을 함께 보내면 하나가 끝난 뒤 다른 하나가 시작해 겹치지 않는다 — 다른 연결이 상품 줄을 잡아 첫째를 작업 한가운데에 세운다
  const hold = await sql.reserve()
  await hold`begin`
  await hold`select 1 from products for update`
  let released = false
  let early = 0
  const both = Promise.all(
    [run(), run()].map((p) =>
      p.then((r) => {
        if (!released) early++
        return r
      })
    )
  )
  await new Promise((r) => setTimeout(r, 300))
  released = true
  await hold`commit`
  hold.release()
  const rs = await both
  assert.deepEqual(rs.map((r) => r.body.canceled as number).sort(), [0, 1])
  assert.equal(
    early,
    1,
    "권고 잠금을 못 잡은 쪽은 줄을 기다리지 않고 0으로 끝난다"
  )
  const mails = (await call(null, "GET", "/api/review/mails")).body
  assert.equal(mails.length, 1)
})

test("작업과 입금 확인이 겹치면 하나만 — 작업이 먼저 주문 줄을 잡으면 자동 취소 · 입금 확인은 409(결제 · 이력이 섞이지 않는다)", async () => {
  // 작업을 상품 줄 앞에 세우고(다른 연결이 잡음) 그 틈에 담당자 입금 확인(기한 뒤 틈도 받아 주는 AD-04)을 보낸다
  const hold = await sql.reserve()
  await hold`begin`
  await hold`select 1 from products for update`
  const job = run()
  await new Promise((r) => setTimeout(r, 200))
  const confirm = call(
    null,
    "POST",
    "/api/review/staff/orders/or-02/confirm-transfer"
  )
  await new Promise((r) => setTimeout(r, 200))
  await hold`commit`
  hold.release()
  const [j, c] = await Promise.all([job, confirm])
  assert.equal(j.body.canceled, 1)
  assert.equal(c.status, 409)
  const o = await sql<
    { status: string; pay_status: string; paid_at: Date | null }[]
  >`select status, pay_status, paid_at from orders where id = 'or-02'`
  assert.deepEqual(o[0], {
    status: "auto_canceled",
    pay_status: "canceled",
    paid_at: null,
  })
  const h = await sql<
    { status: string }[]
  >`select status from order_history where order_id = 'or-02' and status = 'paid'`
  assert.equal(h.length, 0)
})

test("시계 읽기(testGetClock · UW-14) — 실제 시각 0일 · 5일 옮기면 5 · 고정하면 고정 시각 기준 반올림 · 되돌리면 0", async () => {
  const read = async () => (await call(null, "GET", "/api/review/clock")).body
  assert.equal((await read()).shiftDays, 0)
  await call(null, "POST", "/api/review/clock", { shiftDays: 5 })
  const five = await read()
  assert.equal(five.shiftDays, 5)
  assert.ok(Math.abs(Date.parse(five.now) - (Date.now() + 5 * DAY)) < 60_000)
  await call(null, "POST", "/api/review/clock", {
    at: new Date(Date.now() - 2.4 * DAY).toISOString(),
  })
  assert.equal((await read()).shiftDays, -2)
  await call(null, "POST", "/api/review/clock", {})
  assert.equal((await read()).shiftDays, 0)
})
