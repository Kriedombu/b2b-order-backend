// 얇은 한 줄 — 주문 제출(무통장). 재고 · 금액 다시 계산 · 같은 키 · 동시성 — 목은 단일 스레드라 재지 못한 실제 경합을 여기서 처음 잰다(인수인계 §4 동시성 · W3-검토 §7)
// 시험 DB의 실제 PostgreSQL에 같은 앱으로 동시에 보낸다(연결 묶음 — 요청마다 다른 연결 · 트랜잭션)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { D, H, SHIP, useShop } from "./shop-helpers.ts"

const { call, reset, sql, agreed } = await useShop()
beforeEach(reset)

const DAY = 86_400_000
const KST = 9 * 3_600_000
const kstDay = (iso: string) => Math.floor((Date.parse(iso) + KST) / DAY)

const cartTotal = async (u: string) =>
  (await call(u, "GET", "/api/cart")).body.totals.total as number
/** 주문서가 본 것(1.7.0) — 지금 장바구니의 합계와 줄 */
const seenOf = async (u: string) => {
  const cart = (await call(u, "GET", "/api/cart")).body as {
    totals: { total: number }
    lines: {
      product: { id: string; price: { packPrice: number } | null }
      quantity: number
    }[]
  }
  return {
    expectedTotal: cart.totals.total,
    expectedLines: cart.lines.map((l) => ({
      productId: l.product.id,
      quantity: l.quantity,
      packPrice: l.product.price?.packPrice ?? 0,
    })),
  }
}
/** 주문 — 본문에 expectedLines가 없으면 그때 장바구니 줄을 싣는다(같은 키로 다시 보내는 시험은 seenOf로 본문을 먼저 만든다) */
const place = async (u: string, body: object, key?: string) =>
  call(
    u,
    "POST",
    "/api/orders",
    {
      shipping: SHIP,
      payMethod: "transfer",
      agreements: await agreed(),
      source: { kind: "cart" },
      ...("expectedLines" in body
        ? {}
        : { expectedLines: (await seenOf(u)).expectedLines }),
      ...body,
    },
    key
  )
const ordersOf = async (u: string) =>
  (
    await sql<
      { n: number }[]
    >`select count(*)::int as n from orders where account_id = ${u}`
  )[0]!.n
const stockOf = async (id: string) =>
  (
    await sql<
      { stock_qty: number }[]
    >`select stock_qty from products where id = ${id}`
  )[0]!.stock_qty
/** 한빛 장바구니를 주문할 수 있게 — 재고 모자람 · 판매 중지 줄 빼기 */
const orderableCart = async () => {
  await call(H, "POST", "/api/cart/lines/ml-0310/remove")
  await call(H, "POST", "/api/cart/lines/tp-0299/remove")
}

test("무통장 주문(정상) — 201 · 입금 대기 · 기한은 주문한 한국 날짜 + 3일 24:00 · 재고를 뺀다 · 장바구니 빈다 · 새 id는 시드 다음(or-22)", async () => {
  await orderableCart()
  const before = await stockOf("bx-0103")
  const r = await place(H, { expectedTotal: await cartTotal(H) }, "k-1")
  assert.equal(r.status, 201)
  assert.equal(r.body.id, "or-22")
  assert.equal(r.body.status, "awaiting_payment")
  assert.equal(r.body.payment.status, "pending")
  assert.equal((Date.parse(r.body.payment.deadline) + KST) % DAY, 0)
  assert.equal(kstDay(r.body.payment.deadline) - kstDay(r.body.placedAt), 4)
  assert.deepEqual(r.body.actions, ["cancel"])
  assert.equal(await stockOf("bx-0103"), before - 4)
  assert.equal((await call(H, "GET", "/api/cart")).body.lines.length, 0)
  const [mail] = await sql<
    { subject: string }[]
  >`select subject from mail_outbox`
  assert.match(mail!.subject, /주문을 받았습니다/)
})

test("금액 다시 계산(A7) — 화면 합계와 다르면 409 PRICE_CHANGED + 새 합계 · 주문 · 재고 그대로", async () => {
  await orderableCart()
  const total = await cartTotal(H)
  const before = await stockOf("bx-0103")
  const count = await ordersOf(H)
  const r = await place(H, { expectedTotal: total + 1 })
  assert.equal(r.status, 409)
  assert.equal(r.body.code, "PRICE_CHANGED")
  assert.equal(r.body.totals.total, total)
  assert.equal(await stockOf("bx-0103"), before)
  assert.equal(await ordersOf(H), count)
})

test("값 상한(B04) — 담기 수량이 상한을 넘으면 400 · 주문 합계가 DB 정수를 넘으면 400(500 아님) · 주문 · 재고 그대로", async () => {
  const big = await call(H, "POST", "/api/cart/lines", {
    lines: [{ productId: "bx-0103", quantity: 100_000_001 }],
  })
  assert.equal(big.status, 400)
  await orderableCart()
  // 관리자 상한 안의 값이라도 한 주문 합계는 넘을 수 있다 — 재고 · 수량을 DB로 바로 키운다
  await sql`update products set stock_qty = 100000000 where id = 'bx-0103'`
  await sql`update cart_lines set quantity = 5000000 where account_id = ${H} and product_id = 'bx-0103'`
  const total = await cartTotal(H)
  assert.ok(total > 2_147_483_647, `합계 ${total}`)
  const count = await ordersOf(H)
  const r = await place(H, { expectedTotal: total })
  assert.equal(r.status, 400, r.text)
  assert.match(r.type, /problem\+json/)
  assert.equal(await ordersOf(H), count)
  assert.equal(await stockOf("bx-0103"), 100_000_000)
})

test("화면이 본 줄(B02 · B03 · 1.7.0) — 없으면 400 · 수량이 다르면 409 LINES_CHANGED + 품목 · 합계가 같아도 단가가 다르면 409 PRICE_CHANGED + 그 품목 · 주문 · 재고 그대로", async () => {
  await orderableCart()
  const seen = await seenOf(H)
  assert.ok(seen.expectedLines.length >= 2)
  const before = await stockOf("bx-0103")
  const count = await ordersOf(H)
  const missing = await call(H, "POST", "/api/orders", {
    shipping: SHIP,
    payMethod: "transfer",
    agreements: await agreed(),
    source: { kind: "cart" },
    expectedTotal: seen.expectedTotal,
  })
  assert.equal(missing.status, 400)
  // 다른 탭에서 수량을 바꾼 뒤 낡은 주문서로 제출(B03)
  const [first, ...rest] = seen.expectedLines
  const changed = await place(H, {
    expectedTotal: seen.expectedTotal,
    expectedLines: [{ ...first!, quantity: first!.quantity + 1 }, ...rest],
  })
  assert.equal(changed.status, 409, changed.text)
  assert.equal(changed.body.code, "LINES_CHANGED")
  assert.deepEqual(changed.body.productIds, [first!.productId])
  assert.equal(changed.body.totals.total, seen.expectedTotal)
  // 화면 합계는 맞는데 한 줄 단가가 다르다(B02 — 전에는 합계만 봐서 201)
  const priced = await place(H, {
    expectedTotal: seen.expectedTotal,
    expectedLines: [{ ...first!, packPrice: first!.packPrice + 1 }, ...rest],
  })
  assert.equal(priced.status, 409, priced.text)
  assert.equal(priced.body.code, "PRICE_CHANGED")
  assert.deepEqual(priced.body.productIds, [first!.productId])
  const dup = await place(H, {
    expectedTotal: seen.expectedTotal,
    expectedLines: [first, first, ...rest],
  })
  assert.equal(dup.status, 400)
  assert.equal(await ordersOf(H), count)
  assert.equal(await stockOf("bx-0103"), before)
  const ok = await place(H, seen)
  assert.equal(ok.status, 201, ok.text)
})

test("0원 줄(C01) — 할인으로 0원이 된 품목이 있으면 400 · 주문 · 재고 그대로", async () => {
  // 입력 검사를 지나 남을 수 있는 경우 — 할인율이 있는 거래처에서 기본가를 1원으로 낮춘 상품
  await sql`update accounts set discount_rate = 0.5 where id = ${D}`
  await sql`update products set list_price = 1 where id = 'bx-0103'`
  const add = await call(D, "POST", "/api/cart/lines", {
    lines: [{ productId: "bx-0103", quantity: 2 }],
  })
  assert.equal(add.status, 200, add.text)
  const before = await stockOf("bx-0103")
  const count = await ordersOf(D)
  const r = await place(D, { expectedTotal: await cartTotal(D) })
  assert.equal(r.status, 400, r.text)
  assert.equal(await ordersOf(D), count)
  assert.equal(await stockOf("bx-0103"), before)
})

test("거절 사유가 여럿이면 계약 순서로 하나 — 다온 카드 + 빈 장바구니 → PAY_METHOD_NOT_ALLOWED", async () => {
  const r = await place(D, { payMethod: "card", expectedTotal: 0 })
  assert.equal(r.body.code, "PAY_METHOD_NOT_ALLOWED")
  const empty = await place(D, { expectedTotal: 0 })
  assert.equal(empty.body.code, "CART_EMPTY")
})

test("본문이 계약과 다르면 400(우편번호 5자리) · 재전송 기록에도 남는다", async () => {
  const r = await place(
    H,
    { shipping: { ...SHIP, zip: "123" }, expectedTotal: 0 },
    "k-bad"
  )
  assert.equal(r.status, 400)
  const again = await place(
    H,
    { shipping: { ...SHIP, zip: "123" }, expectedTotal: 0 },
    "k-bad"
  )
  assert.equal(again.text, r.text)
})

test("같은 키 · 같은 본문 → 처음 결과 그대로(글자까지 · 그 뒤 상태가 바뀌어도) / 같은 키 · 다른 본문 → 422", async () => {
  await orderableCart()
  const body = await seenOf(H)
  const first = await place(H, body, "k-same")
  await call(H, "POST", `/api/orders/${first.body.id}/cancel`)
  const again = await place(H, body, "k-same")
  assert.equal(again.status, 201)
  assert.equal(again.text, first.text)
  const reused = await place(H, { expectedTotal: 1 }, "k-same")
  assert.equal(reused.status, 422)
  assert.equal(reused.body.code, "IDEMPOTENCY_KEY_REUSED")
})

test("동시 주문 열 번 — 재고 3에 2 + 2가 함께 들어오면 언제나 하나만 201 · 진 쪽 409 OUT_OF_STOCK + 품목 · 재고는 음수가 되지 않는다(A27)", async () => {
  for (const u of [H, D])
    for (const l of (await call(u, "GET", "/api/cart")).body.lines)
      await call(u, "POST", `/api/cart/lines/${l.product.id}/remove`)
  for (let i = 0; i < 10; i++) {
    await call(null, "POST", "/api/review/staff/products", {
      productId: "bx-0105",
      stock: 3,
    })
    await call(H, "POST", "/api/cart/lines", {
      lines: [{ productId: "bx-0105", quantity: 2 }],
    })
    await call(D, "POST", "/api/cart/lines", {
      lines: [{ productId: "bx-0105", quantity: 2 }],
    })
    const [h, d] = await Promise.all([
      place(H, { expectedTotal: await cartTotal(H) }),
      place(D, { expectedTotal: await cartTotal(D) }),
    ])
    assert.deepEqual([h.status, d.status].sort(), [201, 409], `${i}회`)
    const lose = h.status === 409 ? h : d
    assert.equal(lose.body.code, "OUT_OF_STOCK")
    assert.deepEqual(lose.body.productIds, ["bx-0105"])
    assert.equal(await stockOf("bx-0105"), 1)
    const win = h.status === 201 ? [H, h] : [D, d]
    await call(
      win[0] as string,
      "POST",
      `/api/orders/${(win[1] as typeof h).body.id}/cancel`
    )
    await call(lose === h ? H : D, "POST", "/api/cart/lines/bx-0105/remove")
    assert.equal(await stockOf("bx-0105"), 3, "취소하면 재고를 되돌린다")
  }
})

test("같은 키로 동시에 두 번 — 주문 하나 · 두 응답이 글자까지 같다(검수 2-5)", async () => {
  await orderableCart()
  const body = await seenOf(H)
  const count = await ordersOf(H)
  const [a, b] = await Promise.all([
    place(H, body, "k-at-once"),
    place(H, body, "k-at-once"),
  ])
  assert.deepEqual([a.status, b.status], [201, 201])
  assert.equal(a.text, b.text)
  assert.equal(await ordersOf(H), count + 1)
})

test("같은 계정이 다른 키로 동시에 두 번 — 장바구니 하나로 주문은 하나(계정 줄 잠금) · 다른 쪽은 CART_EMPTY", async () => {
  await orderableCart()
  const body = await seenOf(H)
  const [a, b] = await Promise.all([
    place(H, body, "k-a"),
    place(H, body, "k-b"),
  ])
  assert.deepEqual([a.status, b.status].sort(), [201, 409])
  assert.equal((a.status === 409 ? a : b).body.code, "CART_EMPTY")
})

test("주문 뒤 가격을 바꿔도 그 주문의 줄 단가 · 합계는 그대로(A37) · 바로 취소는 입금 대기만(NOT_CANCELABLE)", async () => {
  await orderableCart()
  const o = (await place(H, { expectedTotal: await cartTotal(H) })).body
  await call(null, "POST", "/api/review/staff/prices", {
    productId: "bx-0103",
    listPrice: 99_000,
  })
  const after = (await call(H, "GET", `/api/orders/${o.id}`)).body
  assert.deepEqual(after.lines, o.lines)
  assert.deepEqual(after.totals, o.totals)
  const paid = await call(H, "POST", "/api/orders/or-04/cancel")
  assert.equal(paid.status, 409)
  assert.equal(paid.body.code, "NOT_CANCELABLE")
})

test("B05(1.8.0) — 견적에서 온 주문은 견적 뒤 MOQ · 주문 단위가 바뀌어도 견적 수량 그대로 201 · 같은 MOQ에서 장바구니 주문은 409 QTY_RULE", async () => {
  // 견적 qt-02(한빛 · 견적서 받음): cs-0410 × 20 — 견적 뒤 MOQ를 30으로 올린다(장바구니 cs-0410 × 20도 같은 규칙에 걸린다)
  await sql`update products set moq = 30 where id = 'cs-0410'`
  const q = (await call(H, "GET", "/api/quotes/qt-02")).body as {
    totals: { total: number }
    lines: { productId: string; quantity: number; quotedPackPrice: number }[]
  }
  assert.equal(q.lines.find((l) => l.productId === "cs-0410")?.quantity, 20)
  const before = await stockOf("cs-0410")
  const r = await place(H, {
    source: { kind: "quote", quoteId: "qt-02" },
    expectedLines: q.lines.map((l) => ({
      productId: l.productId,
      quantity: l.quantity,
      packPrice: l.quotedPackPrice,
    })),
    expectedTotal: q.totals.total,
  })
  assert.equal(r.status, 201, r.text)
  assert.equal(r.body.priceSource, "quote")
  assert.equal(await stockOf("cs-0410"), before - 20)

  await orderableCart()
  await sql`insert into cart_lines (account_id, product_id, quantity) values (${H}, 'cs-0410', 20)`
  const cart = await place(H, { expectedTotal: await cartTotal(H) })
  assert.equal(cart.status, 409)
  assert.equal(cart.body.code, "QTY_RULE")
})
