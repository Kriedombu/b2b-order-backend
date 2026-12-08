// 시험 약속 testSetPg(계약 1.9.0 · 검토 모드에서만) — down true면 거래처 바로 취소(카드 입금 대기)의 결제 대행사 조회가 답하지 않는 것처럼 502 PG_UNAVAILABLE.
// 결제 키가 없어도(판정 표 백엔드) 흉내한다 · 기억하지 않음(같은 키로 다시 → down false면 200) · 무통장은 그대로 · testReset이 끈다
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, SHIP, useShop } from "./shop-helpers.ts"

const { call, reset, agreed } = await useShop()
beforeEach(async () => {
  await reset()
})

const setPg = (body: unknown) => call(null, "POST", "/api/review/pg", body)

/** 한빛 주문 하나(입금 대기) */
async function order(payMethod: "card" | "transfer") {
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
    payMethod,
    agreements: await agreed(),
    expectedTotal: cart.totals.total,
  })
  assert.equal(o.status, 201)
  return o.body as { id: string }
}

test("testSetPg — 본문 틀림 400 · down true/false 204", async () => {
  assert.equal((await setPg({})).status, 400)
  assert.equal((await setPg({ down: "yes" })).status, 400)
  assert.equal((await setPg({ down: true })).status, 204)
  assert.equal((await setPg({ down: false })).status, 204)
})

test("down — 카드 입금 대기 바로 취소 502 PG_UNAVAILABLE · 같은 키로 다시 502 · 주문 그대로 → down false · 같은 키로 다시 200(기억하지 않음)", async () => {
  const o = await order("card")
  assert.equal((await setPg({ down: true })).status, 204)
  const first = await call(
    H,
    "POST",
    `/api/orders/${o.id}/cancel`,
    undefined,
    "K"
  )
  assert.equal(first.status, 502)
  assert.equal(first.body.code, "PG_UNAVAILABLE")
  assert.equal(first.body.title, "결제 상태를 확인하지 못했습니다")
  const again = await call(
    H,
    "POST",
    `/api/orders/${o.id}/cancel`,
    undefined,
    "K"
  )
  assert.deepEqual([again.status, again.body], [502, first.body])
  assert.equal(
    (await call(H, "GET", `/api/orders/${o.id}`)).body.status,
    "awaiting_payment"
  )
  assert.equal((await setPg({ down: false })).status, 204)
  const ok = await call(H, "POST", `/api/orders/${o.id}/cancel`, undefined, "K")
  assert.equal(ok.status, 200)
  assert.equal(ok.body.status, "canceled")
  // 이제 기억했다 — 같은 키는 처음 결과(200) 그대로
  const replay = await call(
    H,
    "POST",
    `/api/orders/${o.id}/cancel`,
    undefined,
    "K"
  )
  assert.deepEqual([replay.status, replay.body], [200, ok.body])
})

test("down이어도 무통장 입금 대기는 그대로 취소 · 이미 취소된 카드 주문은 409 NOT_CANCELABLE(조회 앞)", async () => {
  const t = await order("transfer")
  await setPg({ down: true })
  assert.equal(
    (await call(H, "POST", `/api/orders/${t.id}/cancel`)).status,
    200
  )
  await setPg({ down: false })
  await reset()
  const c = await order("card")
  assert.equal(
    (await call(H, "POST", `/api/orders/${c.id}/cancel`)).status,
    200
  )
  await setPg({ down: true })
  const r = await call(H, "POST", `/api/orders/${c.id}/cancel`)
  assert.equal(r.status, 409)
  assert.equal(r.body.code, "NOT_CANCELABLE")
})

test("testReset이 흉내를 끈다", async () => {
  await setPg({ down: true })
  await reset()
  const c = await order("card")
  assert.equal(
    (await call(H, "POST", `/api/orders/${c.id}/cancel`)).status,
    200
  )
})
