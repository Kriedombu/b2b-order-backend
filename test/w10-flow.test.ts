// 계약 1.10.0 요청 처리 흐름(변경안 4절) — 새 거절 글이 필요 없는 몫: 관리자 요청 거절(6-①) · 다시 요청(결정 ⑦) · 견적 거절(9-①) · 답 칸(9-②) ·
// 차수 · 앞 판 합계(왕복-16) · 전환 시각(마-06) · 취소된 견적 주문 뒤 견적 되살림(9-⑤ · 결정 ⑧ — DB 트리거). 거둠(6-② · 9-③)은 웹 문구 뒤 w10-flow-codes
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, SHIP, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)

test("요청 거절(6-①) — 요청 전 상태로 · 거래처 lastClaim에 사유 · 이력 claim_rejected · 다시 요청 됨(⑦) · 열린 요청이 없으면 409", async () => {
  const before = await call(H, "GET", "/api/orders/or-10")
  assert.equal(before.body.status, "cancel_requested")
  const r = await admin(
    "/orders/or-10/claim/reject",
    { reason: "이미 출고 준비가 끝났습니다" },
    "cr-1"
  )
  assert.equal(r.status, 200, r.text)
  const after = await call(H, "GET", "/api/orders/or-10")
  assert.notEqual(after.body.status, "cancel_requested")
  assert.equal(after.body.lastClaim.outcome, "rejected")
  assert.equal(after.body.lastClaim.reason, "이미 출고 준비가 끝났습니다")
  assert.equal(
    (after.body.history as { event: string }[]).at(-1)!.event,
    "claim_rejected"
  )
  const again = await admin(
    "/orders/or-10/claim/reject",
    { reason: "두 번째" },
    "cr-2"
  )
  assert.equal(again.status, 409)
  // 거절 뒤 다시 요청(결정 ⑦) — 무통장이면 환불 계좌
  const req = await call(H, "POST", "/api/orders/or-10/cancel-request", {
    reason: "다시 요청",
    refundAccount: {
      bank: "국민은행",
      number: "123-456-789012",
      holder: "한빛",
    },
  })
  assert.equal(req.status, 200, req.text)
  const [n] = await sql<
    { n: number }[]
  >`select count(*)::int as n from order_claims where order_id = 'or-10'`
  assert.ok(n!.n >= 2, "앞 요청이 남는다")
})

/** 그 계정이 가진 요청됨 견적 하나 */
async function requestedQuote() {
  const list = (await admin("/quotes?status=requested")).body.items as {
    id: string
    accountId: string
  }[]
  return list[0]!
}
async function offer(
  id: string,
  reply: string | null,
  price: number,
  key: string
) {
  const d = await admin(`/quotes/${id}`)
  return admin(
    `/quotes/${id}/offer`,
    {
      lines: (d.body.lines as { productId: string }[]).map((l) => ({
        productId: l.productId,
        quotedPackPrice: price,
      })),
      validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      reply,
    },
    key
  )
}

test("견적 거절(9-①) — 거래처 견적 상세에 rejectReason · 두 번 거절 409 QUOTE_CLOSED", async () => {
  const q = await requestedQuote()
  const r = await admin(
    `/quotes/${q.id}/reject`,
    { reason: "단종 품목" },
    "qr-1"
  )
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.status, "rejected")
  assert.equal(r.body.rejectReason, "단종 품목")
  const mine = await call(q.accountId, "GET", `/api/quotes/${q.id}`)
  assert.equal(mine.body.status, "rejected")
  assert.equal(mine.body.rejectReason, "단종 품목")
  const again = await admin(
    `/quotes/${q.id}/reject`,
    { reason: "다시 거절" },
    "qr-2"
  )
  assert.equal(again.status, 409)
  assert.equal(again.body.code, "QUOTE_CLOSED")
})

test("견적 답 칸(9-②) · 차수 · 앞 판 합계(왕복-16)", async () => {
  const q = await requestedQuote()
  assert.equal(
    (await offer(q.id, "말씀하신 규격으로 맞췄습니다", 1000, "qo-1")).status,
    200
  )
  const first = await call(q.accountId, "GET", `/api/quotes/${q.id}`)
  assert.equal(first.body.reply, "말씀하신 규격으로 맞췄습니다")
  assert.equal(first.body.revision, 1)
  assert.equal(first.body.previousTotal, null)
  assert.equal((await offer(q.id, null, 900, "qo-2")).status, 200)
  const second = await call(q.accountId, "GET", `/api/quotes/${q.id}`)
  assert.equal(second.body.revision, 2)
  assert.equal(second.body.previousTotal, first.body.total)
  assert.ok(second.body.total < first.body.total)
})

test("취소된 견적 주문 뒤 견적 되살림(9-⑤ · 결정 ⑧) · 전환 시각(마-06)", async () => {
  const q = await requestedQuote()
  // 재고가 견적 수량보다 넉넉하게(시드 재고는 견적 수량보다 적을 수 있다)
  await sql`update products set stock_qty = 1000000 where id in (select product_id from quote_lines where quote_id = ${q.id})`
  assert.equal((await offer(q.id, null, 1000, "qo-3")).status, 200)
  const detail = (await call(q.accountId, "GET", `/api/quotes/${q.id}`)).body
  const settings = (await call(null, "GET", "/api/settings")).body as {
    documents: { doc: string; version: string }[]
  }
  const place = () =>
    call(q.accountId, "POST", "/api/orders", {
      source: { kind: "quote", quoteId: q.id },
      expectedLines: (
        detail.lines as {
          productId: string
          quantity: number
          quotedPackPrice: number
        }[]
      ).map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        packPrice: l.quotedPackPrice,
      })),
      shipping: SHIP,
      payMethod: "transfer",
      expectedTotal: detail.total,
      agreements: settings.documents.map((d) => ({
        doc: d.doc,
        version: d.version,
      })),
    })
  const o = await place()
  assert.equal(o.status, 201, o.text)
  const converted = (await admin("/quotes?status=converted")).body.items as {
    id: string
    convertedAt: string | null
  }[]
  assert.ok(converted.find((x) => x.id === q.id)?.convertedAt)
  const cancel = await call(
    q.accountId,
    "POST",
    `/api/orders/${o.body.id}/cancel`
  )
  assert.equal(cancel.status, 200, cancel.text)
  const revived = await call(q.accountId, "GET", `/api/quotes/${q.id}`)
  assert.equal(revived.body.status, "offered")
  assert.equal(revived.body.orderId, null)
  const again = await place()
  assert.equal(again.status, 201, again.text)
})
