// 계약 1.11.0 나 — 견적서 차수 기록(거래처 QuoteDetail.offers · 어드민 판 reply)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

type Offer = {
  no: number
  reply: string | null
  total: number
  sentBy?: string | null
  lines: { productId: string; quotedPackPrice: number }[]
}

async function offer(id: string, price: number, reply: string, key: string) {
  const lines = await sql<{ product_id: string }[]>`
    select product_id from quote_lines where quote_id = ${id} order by line_no`
  const r = await admin(
    `/quotes/${id}/offer`,
    {
      lines: lines.map((l) => ({
        productId: l.product_id,
        quotedPackPrice: price,
      })),
      validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      reply,
    },
    key
  )
  assert.equal(r.status, 200, r.text)
  return r
}

test("답을 바꿔 두 번 보냄 — 거래처 기록은 최근 판부터 · 판마다 그 답 · 보낸 사람 없음", async () => {
  await offer("qt-01", 30000, "첫 답입니다", "of-1")
  const r = await offer("qt-01", 28000, "둘째 답입니다", "of-2")
  const mine = (await call(H, "GET", "/api/quotes/qt-01")).body
  const offers = mine.offers as Offer[]
  assert.equal(offers.length, 2)
  assert.deepEqual(
    offers.map((o) => [o.no, o.reply]),
    [
      [2, "둘째 답입니다"],
      [1, "첫 답입니다"],
    ]
  )
  assert.ok(
    offers.every((o) => !("sentBy" in o)),
    "거래처에 보낸 사람이 갔다"
  )
  assert.ok(offers[0]!.total < offers[1]!.total)
  assert.equal(offers[0]!.total, mine.total, "지금 판 합계 = 견적 합계")
  // 어드민은 같은 기록 + 보낸 사람
  const staff = r.body.offers as Offer[]
  assert.deepEqual(
    staff.map((o) => [o.no, o.reply]),
    [
      [2, "둘째 답입니다"],
      [1, "첫 답입니다"],
    ]
  )
  assert.ok(staff.every((o) => typeof o.sentBy === "string"))
})

test("1.11.0 전에 보낸 판(답 없음) — 마지막 판만 quotes.reply · 그 앞은 null", async () => {
  const mine = (await call(H, "GET", "/api/quotes/qt-07")).body
  const offers = mine.offers as Offer[]
  assert.equal(offers.length, 2)
  assert.equal(offers[0]!.reply, mine.reply)
  assert.ok(mine.reply)
  assert.equal(offers[1]!.reply, null)
})

test("아직 보내지 않은 견적 — 빈 기록", async () => {
  const mine = (await call(H, "GET", "/api/quotes/qt-01")).body
  assert.deepEqual(mine.offers, [])
})
