// 계약 1.10.0 요청 처리 흐름(변경안 4절) — 새 거절 글(웹 문구 원본 2c5310a)이 들어온 몫: 요청 거둠(6-②) · 견적 거둠(9-③) · 환불 계좌 고치기(R16) · 주문 동의 필수(합본 R07)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, SHIP, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, agreed } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)

test("요청 거둠(6-②) — 열린 요청이면 요청 전 상태로 · 이력 claim_withdrawn · 두 번째는 409 CLAIM_CLOSED", async () => {
  const r = await call(
    H,
    "POST",
    "/api/orders/or-10/claim/withdraw",
    undefined,
    "cw-1"
  )
  assert.equal(r.status, 200, r.text)
  assert.notEqual(r.body.status, "cancel_requested")
  assert.equal(r.body.lastClaim.outcome, "withdrawn")
  assert.equal(
    (r.body.history as { event: string }[]).at(-1)!.event,
    "claim_withdrawn"
  )
  const again = await call(
    H,
    "POST",
    "/api/orders/or-10/claim/withdraw",
    undefined,
    "cw-2"
  )
  assert.equal(again.status, 409)
  assert.equal(again.body.code, "CLAIM_CLOSED")
})

test("견적 거둠(9-③) — 요청됨만 · 거둔 뒤 다시 거두면 409 QUOTE_CLOSED", async () => {
  const list = (await admin("/quotes?status=requested")).body.items as {
    id: string
    accountId: string
  }[]
  const q = list[0]!
  const r = await call(
    q.accountId,
    "POST",
    `/api/quotes/${q.id}/withdraw`,
    undefined,
    "qw-1"
  )
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.status, "withdrawn")
  const again = await call(
    q.accountId,
    "POST",
    `/api/quotes/${q.id}/withdraw`,
    undefined,
    "qw-2"
  )
  assert.equal(again.status, 409)
  assert.equal(again.body.code, "QUOTE_CLOSED")
})

test("환불 계좌 고치기(R16) — 다시 확인 전 403 · 환불 대기 무통장은 바뀜 · 아니면 409 REFUND_ACCOUNT_LOCKED", async () => {
  const body = {
    bank: "국민은행",
    number: "123456-78-901234",
    holder: "한빛물산",
  }
  assert.equal(
    (await call(H, "PATCH", "/api/orders/or-12/refund-account", body)).status,
    403
  )
  assert.equal(
    (await call(H, "POST", "/api/me/reauth", { password: "test1234" })).status,
    200
  )
  const r = await call(
    H,
    "PATCH",
    "/api/orders/or-12/refund-account",
    body,
    "ra-1"
  )
  assert.equal(r.status, 200, r.text)
  const locked = await call(
    H,
    "PATCH",
    "/api/orders/or-10/refund-account",
    body,
    "ra-2"
  )
  assert.equal(locked.status, 409, locked.text)
  assert.equal(locked.body.code, "REFUND_ACCOUNT_LOCKED")
})

test("주문 동의 필수(R07) — 동의가 빠지거나 옛 판이면 409 AGREEMENT_REQUIRED · 다 있으면 201", async () => {
  await call(H, "POST", "/api/cart/lines/ml-0310/remove")
  await call(H, "POST", "/api/cart/lines/tp-0299/remove")
  const cart = (await call(H, "GET", "/api/cart")).body
  const settings = (await call(null, "GET", "/api/settings")).body as {
    documents: { doc: string; version: string }[]
  }
  const all = settings.documents.map((d) => ({
    doc: d.doc,
    version: d.version,
  }))
  const place = (agreements: { doc: string; version: string }[], key: string) =>
    call(
      H,
      "POST",
      "/api/orders",
      {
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
        payMethod: "transfer",
        expectedTotal: cart.totals.total,
        agreements,
      },
      key
    )
  const missing = await place(all.slice(1), "ag-1")
  assert.equal(missing.status, 409, missing.text)
  assert.equal(missing.body.code, "AGREEMENT_REQUIRED")
  const old = await place(
    all.map((a, i) => (i === 0 ? { ...a, version: "0000-01-01" } : a)),
    "ag-2"
  )
  assert.equal(old.status, 409, old.text)
  assert.equal(old.body.code, "AGREEMENT_REQUIRED")
  const ok = await place(all, "ag-3")
  assert.equal(ok.status, 201, ok.text)
})

// ── 웹 판정 표 백엔드 벌(2026-11-13)에서 찾은 것 ──

test("거절 · 거둔 견적으로 주문 → 409 QUOTE_NOT_OFFERED(재고 · 0원 줄보다 먼저 — 웹 판정 표)", async () => {
  for (const id of ["qt-06", "qt-08"]) {
    const q = (await call(H, "GET", `/api/quotes/${id}`)).body
    const r = await call(H, "POST", "/api/orders", {
      source: { kind: "quote", quoteId: id },
      shipping: SHIP,
      payMethod: "transfer",
      expectedTotal: q.totals?.total ?? 0,
      expectedLines: (
        q.lines as {
          productId: string
          quantity: number
          quotedPackPrice: number | null
        }[]
      ).map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        packPrice: l.quotedPackPrice ?? 0,
      })),
      agreements: await agreed(),
    })
    assert.equal(r.status, 409, `${id} ${r.text}`)
    assert.equal(r.body.code, "QUOTE_NOT_OFFERED", id)
  }
})

test("시험 약속 견적서 보내기 — 답(앞뒤 공백 뗌) · 1,001자 400 · 거둔 견적은 409(웹 판정 표)", async () => {
  const send = (id: string, reply: unknown) =>
    app.request(`/api/review/staff/quotes/${id}/offer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        lines: [
          { productId: "tp-0301", quotedPackPrice: 35000 },
          { productId: "tp-0299", quotedPackPrice: 34000 },
        ],
        validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString(),
        reply,
      }),
    })
  assert.equal((await send("qt-05", "  한 번 더 내렸습니다.  ")).status, 204)
  const q = (await call(H, "GET", "/api/quotes/qt-05")).body
  assert.equal(q.reply, "한 번 더 내렸습니다.")
  assert.equal(q.revision, 2)
  assert.equal((await send("qt-05", "가".repeat(1001))).status, 400)
  assert.equal((await send("qt-08", null)).status, 409)
})
