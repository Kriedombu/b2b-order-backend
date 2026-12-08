// 계약 1.11.0 가 — 같은 품목으로 다시 요청(requoteQuote · 「한 줄이라도 걸리면 통째로」)
// 시드: qt-06 거절 · qt-08 거둠 · qt-04 견적서 기한 지남 · qt-01 요청됨(모두 한빛)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

const requote = (
  id: string,
  key: string,
  memo: unknown = "다시 부탁드립니다"
) => call(H, "POST", `/api/quotes/${id}/requote`, { memo }, key)

test("거절 견적 — 201 새 견적(요청됨 · 같은 품목 · 수량 · previousQuote) · 견적함 그대로 · 옛 견적은 nextQuote · canRequote false", async () => {
  const basket = (await call(H, "GET", "/api/quote-basket")).body
  const before = (await call(H, "GET", "/api/quotes/qt-06")).body
  assert.equal(before.canRequote, true)
  assert.equal(before.nextQuote, null)
  const r = await requote("qt-06", "rq-1")
  assert.equal(r.status, 201, r.text)
  assert.equal(r.body.status, "requested")
  assert.equal(r.body.revision, 0)
  assert.equal(r.body.memo, "다시 부탁드립니다")
  assert.notEqual(r.body.number, before.number)
  assert.deepEqual(r.body.previousQuote, {
    id: "qt-06",
    number: before.number,
    status: "rejected",
  })
  assert.deepEqual(
    r.body.lines.map((l: { productId: string; quantity: number }) => [
      l.productId,
      l.quantity,
    ]),
    before.lines.map((l: { productId: string; quantity: number }) => [
      l.productId,
      l.quantity,
    ])
  )
  assert.deepEqual((await call(H, "GET", "/api/quote-basket")).body, basket)
  const after = (await call(H, "GET", "/api/quotes/qt-06")).body
  assert.equal(after.nextQuote.id, r.body.id)
  assert.equal(after.canRequote, false)
  // 같은 키 → 같은 새 견적
  const again = await requote("qt-06", "rq-1")
  assert.equal(again.body.id, r.body.id)
  // 두 번째 다시 요청 → 409 NOT_REQUOTABLE + nextQuoteId
  const twice = await requote("qt-06", "rq-2")
  assert.equal(twice.status, 409)
  assert.equal(twice.body.code, "NOT_REQUOTABLE")
  assert.equal(twice.body.nextQuoteId, r.body.id)
  // 어드민 새 견적 상세 — 원래 견적 · 거절 사유
  const staff = (await admin(`/quotes/${r.body.id}`)).body
  assert.equal(staff.previousQuote.id, "qt-06")
  assert.ok(staff.previousQuote.rejectReason)
  assert.equal((await admin("/quotes/qt-06")).body.nextQuote.id, r.body.id)
})

test("요청됨 · 남의 견적 · 메모 501자 · 등급 권한", async () => {
  const live = await requote("qt-01", "rq-3")
  assert.equal(live.status, 409)
  assert.equal(live.body.code, "NOT_REQUOTABLE")
  assert.equal(live.body.nextQuoteId, undefined)
  const other = await call(
    "acc-dawon",
    "POST",
    "/api/quotes/qt-06/requote",
    { memo: null },
    "rq-4"
  )
  assert.equal(other.status, 404)
  assert.equal((await requote("qt-06", "rq-5", "가".repeat(501))).status, 400)
  await sql`update accounts set grade_id = 'C' where id = ${H}`
  const noGrade = await requote("qt-06", "rq-6")
  assert.equal(noGrade.body.code, "QUOTE_NOT_ALLOWED")
  assert.equal(
    (await call(H, "GET", "/api/quotes/qt-06")).body.canRequote,
    false
  )
})

test("판매 중지 줄 → 통째로 409 LINE_UNAVAILABLE(다시 요청 글) · 수량 기준 바뀜 → QTY_RULE · 새 견적 없음", async () => {
  const count = async () =>
    (await sql<{ n: number }[]>`select count(*)::int as n from quotes`)[0]!.n
  const n = await count()
  await sql`update products set discontinued = true where id = 'lb-0640'`
  const gone = await requote("qt-08", "rq-7")
  assert.equal(gone.status, 409)
  assert.equal(gone.body.code, "LINE_UNAVAILABLE")
  assert.equal(gone.body.title, "같은 품목으로 요청할 수 없습니다")
  await sql`update products set discontinued = false, moq = 1000 where id = 'gl-0802'`
  const qty = await requote("qt-06", "rq-8")
  assert.equal(qty.body.code, "QTY_RULE")
  assert.equal(await count(), n)
})

test("동시에 두 번 — 201 하나 + 409 하나(DB가 지킴)", async () => {
  const [a, b] = await Promise.all([
    requote("qt-08", "rq-9"),
    requote("qt-08", "rq-10"),
  ])
  assert.deepEqual([a.status, b.status].sort(), [201, 409])
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from quotes where previous_quote_id = 'qt-08'`
  assert.equal(row!.n, 1)
})

test("기한 지난 견적 — 다시 요청 뒤 담당자 보내기 · 거절은 409 QUOTE_CLOSED · 시험 약속 409", async () => {
  assert.equal(
    (await call(H, "GET", "/api/quotes/qt-04")).body.status,
    "expired"
  )
  const r = await requote("qt-04", "rq-11")
  assert.equal(r.status, 201, r.text)
  const offer = await admin(
    "/quotes/qt-04/offer",
    {
      lines: [{ productId: "lb-0601", quotedPackPrice: 20000 }],
      validUntil: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    },
    "rq-12"
  )
  assert.equal(offer.status, 409, offer.text)
  assert.equal(offer.body.code, "QUOTE_CLOSED")
  assert.equal(offer.body.quoteStatus, "expired")
  const reject = await admin(
    "/quotes/qt-04/reject",
    { reason: "새 견적에서 처리" },
    "rq-13"
  )
  assert.equal(reject.body.code, "QUOTE_CLOSED")
  const review = await app.request("/api/review/staff/quotes/qt-04/offer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      lines: [{ productId: "lb-0601", quotedPackPrice: 20000 }],
      validUntil: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    }),
  })
  assert.equal(review.status, 409)
})
