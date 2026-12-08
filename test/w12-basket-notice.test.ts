// 계약 1.12.0 나 — 견적함 줄 알림(QuoteBasket.lines[].notice · 6차 고침 10)
// 장바구니 판정 그대로: unavailable(판매 중지 · 공개 안 됨) → qty_rule(MOQ · 주문 단위) → stock_short(재고) · price_changed 없음
// 시드: 한빛 견적함 fm-0502 × 4(MOQ 4 · 단위 2 · 재고 10) · ml-0310 × 2(재고 0)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, useShop } from "./shop-helpers.ts"

const { call, reset, sql } = await useShop()
beforeEach(reset)

const notices = async () =>
  Object.fromEntries(
    (
      (await call(H, "GET", "/api/quote-basket")).body.lines as {
        product: { id: string }
        notice: string
      }[]
    ).map((l) => [l.product.id, l.notice])
  )

test("시드 그대로 — fm-0502 none · ml-0310 stock_short(재고 0)", async () => {
  assert.deepEqual(await notices(), {
    "fm-0502": "none",
    "ml-0310": "stock_short",
  })
})

test("판매 중지 · 공개 대상 밖 → unavailable · 그 견적함으로 요청하면 409 LINE_UNAVAILABLE", async () => {
  await sql`update products set discontinued = true where id = 'fm-0502'`
  await sql`update products set audience = 'selected' where id = 'ml-0310'`
  assert.deepEqual(await notices(), {
    "fm-0502": "unavailable",
    "ml-0310": "unavailable",
  })
  const r = await call(H, "POST", "/api/quotes", { memo: null }, "bn-1")
  assert.equal(r.status, 409)
  assert.equal(r.body.code, "LINE_UNAVAILABLE")
})

test("최소 주문 수량 · 주문 단위 → qty_rule(요청하면 409 QTY_RULE) · 재고 부족 → stock_short(요청은 됨 — Q8)", async () => {
  await sql`update products set moq = 6, step = 6 where id = 'fm-0502'`
  assert.deepEqual(await notices(), {
    "fm-0502": "qty_rule",
    "ml-0310": "stock_short",
  })
  const r = await call(H, "POST", "/api/quotes", { memo: null }, "bn-2")
  assert.equal(r.status, 409)
  assert.equal(r.body.code, "QTY_RULE")
  await sql`update products set moq = 2, step = 2 where id = 'fm-0502'`
  const ok = await call(H, "POST", "/api/quotes", { memo: null }, "bn-3")
  assert.equal(ok.status, 201, ok.text)
})

test("겹치면 앞의 것 — 판매 중지 + 수량 규칙 + 재고 부족은 unavailable · 수량 규칙 + 재고 부족은 qty_rule", async () => {
  await sql`update products set discontinued = true, moq = 6, step = 6, stock_qty = 0 where id = 'fm-0502'`
  await sql`update products set moq = 3, step = 3, stock_qty = 0 where id = 'ml-0310'`
  assert.deepEqual(await notices(), {
    "fm-0502": "unavailable",
    "ml-0310": "qty_rule",
  })
})

test("담기 · 수량 응답도 같은 칸", async () => {
  await sql`update products set stock_qty = 1 where id = 'fm-0502'`
  const r = await call(
    H,
    "POST",
    "/api/quote-basket/lines/fm-0502/quantity",
    { quantity: 8 },
    "bn-4"
  )
  assert.equal(r.status, 200, r.text)
  const line = r.body.lines.find(
    (l: { product: { id: string } }) => l.product.id === "fm-0502"
  )
  assert.equal(line.notice, "stock_short")
})
