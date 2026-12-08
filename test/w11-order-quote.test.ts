// 계약 1.11.0 다 — 주문 목록의 견적(OrderSummary.quoteId · AdminOrderSummary.quote — 상세에서 요약으로 올림)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

type Row = { id: string; quoteId?: string | null; quote?: unknown }

test("거래처 주문 목록 — 견적 주문은 quoteId · 그 밖 null · 상세도 같은 값", async () => {
  const items = (await call(H, "GET", "/api/orders?size=48")).body
    .items as Row[]
  const fromQuote = items.find((o) => o.id === "or-15")
  assert.equal(fromQuote?.quoteId, "qt-03")
  assert.ok(
    items.filter((o) => o.id !== "or-15").every((o) => o.quoteId === null),
    "견적이 아닌 주문에 quoteId"
  )
  const detail = (await call(H, "GET", "/api/orders/or-15")).body
  assert.equal(detail.quoteId, "qt-03")
})

test("어드민 주문 목록 — 견적 주문은 quote { id, number } · 그 밖 null · 상세도 같은 값", async () => {
  const items = (await admin("/orders?size=100")).body.items as Row[]
  const row = items.find((o) => o.id === "or-15")
  assert.deepEqual(
    (row?.quote as { id: string } | null)?.id,
    "qt-03",
    JSON.stringify(row)
  )
  assert.match((row?.quote as { number: string }).number, /^Q/)
  assert.ok(
    items.filter((o) => o.id !== "or-15").every((o) => o.quote === null)
  )
  const detail = (await admin("/orders/or-15")).body
  assert.deepEqual(detail.quote, row?.quote)
})
