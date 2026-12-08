// 계약 1.10.0 주문 · 결제 정보(변경안 7절) — 입금 계좌 사본(N01) · 환불 칸 · 처리자(R18 · 단골-08) · 이력 사건 줄(마-11) · 거래처 주문 검색(단골-06) ·
// 장바구니 수량 규칙 알림(D21) · 은행 목록(왕복-21 · 결정 ⑭). 영수증 주소는 가짜 결제사가 있는 card.test.ts
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, SHIP, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)

async function transferOrder() {
  await call(H, "POST", "/api/cart/lines/ml-0310/remove")
  await call(H, "POST", "/api/cart/lines/tp-0299/remove")
  const cart = (await call(H, "GET", "/api/cart")).body
  const settings = (await call(null, "GET", "/api/settings")).body as {
    documents: { doc: string; version: string }[]
  }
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
    payMethod: "transfer",
    expectedTotal: cart.totals.total,
    agreements: settings.documents.map((d) => ({
      doc: d.doc,
      version: d.version,
    })),
  })
  assert.equal(o.status, 201, o.text)
  return o.body as {
    id: string
    number: string
    payment: { depositTo: { bank: string } }
  }
}

test("입금 계좌 사본(N01) — 주문 뒤 운영 설정을 바꿔도 접수된 주문의 계좌는 그대로", async () => {
  const o = await transferOrder()
  const before = o.payment.depositTo.bank
  const changed = await admin(
    "/settings",
    {
      depositAccount: {
        bank: "신한은행",
        number: "999-999-9999",
        holder: "새 예금주",
      },
    },
    undefined,
    undefined,
    "PATCH"
  )
  assert.equal(changed.status, 200, changed.text)
  const again = await call(H, "GET", `/api/orders/${o.id}`)
  assert.equal(again.body.payment.depositTo.bank, before)
  assert.notEqual(before, "신한은행")
})

test("환불 칸 · 처리자 · 이력 사건(R18 · 마-11) — 무통장 환불 완료면 거래처 refundAmount · refundedAt · 관리자 refundedBy · 이력 event refunded", async () => {
  // 시드의 환불 대기 주문(or-12) — 관리자가 환불 완료
  const r = await admin("/orders/or-12/status", { to: "refunded" }, "rf-1")
  assert.equal(r.status, 200, r.text)
  assert.ok(r.body.refundedBy)
  const mine = await call(H, "GET", "/api/orders/or-12")
  assert.equal(mine.body.payment.refundAmount, mine.body.total)
  assert.ok(mine.body.payment.refundedAt)
  const ev = (mine.body.history as { event: string }[]).map((h) => h.event)
  assert.ok(ev.includes("refunded"), ev.join(","))
  assert.ok(
    (mine.body.history as { event: string }[]).every(
      (h) => typeof h.event === "string"
    )
  )
})

test("송장 고침은 이력에 shipment_updated 한 줄(마-11)", async () => {
  const shipped = (await admin("/orders?status=shipped")).body.items as {
    id: string
  }[]
  const id = shipped[0]!.id
  const d = await admin(`/orders/${id}`)
  const r = await admin(
    `/orders/${id}/shipment`,
    { carrier: d.body.shipment.carrier, trackingNo: "123412341234" },
    "sh-1",
    undefined,
    "PATCH"
  )
  assert.equal(r.status, 200, r.text)
  const events = (r.body.history as { event: string }[]).map((h) => h.event)
  assert.equal(events.at(-1), "shipment_updated")
})

test("거래처 주문 검색(단골-06) — 주문번호(하이픈 없이도) · 품목 이름으로 · 51자는 400", async () => {
  const all = (await call(H, "GET", "/api/orders")).body.items as {
    number: string
    firstLineName: string
  }[]
  const first = all[0]!
  const byNo = (
    await call(H, "GET", `/api/orders?q=${first.number.replaceAll("-", "")}`)
  ).body.items as { number: string }[]
  assert.ok(byNo.some((o) => o.number === first.number))
  const byName = (
    await call(
      H,
      "GET",
      `/api/orders?q=${encodeURIComponent(first.firstLineName)}`
    )
  ).body.items as { number: string }[]
  assert.ok(byName.some((o) => o.number === first.number))
  assert.equal(
    (await call(H, "GET", `/api/orders?q=${"가".repeat(51)}`)).status,
    400
  )
})

test("장바구니 줄 알림 qty_rule(D21) — 담은 뒤 MOQ가 오르면 qty_rule · 주문 불가", async () => {
  const cart = (await call(H, "GET", "/api/cart")).body
  const line = (
    cart.lines as {
      product: { id: string }
      quantity: number
      notice: string
    }[]
  ).find((l) => l.notice === "none")!
  await sql`update products set moq = ${line.quantity + 1}, step = 1 where id = ${line.product.id}`
  const after = (await call(H, "GET", "/api/cart")).body
  const same = (
    after.lines as { product: { id: string }; notice: string }[]
  ).find((l) => l.product.id === line.product.id)!
  assert.equal(same.notice, "qty_rule")
  assert.equal(after.orderable, false)
})

test("은행 목록(결정 ⑭) — 설정에 banks · 목록 밖 이름은 422 · 「기타: …」는 받음", async () => {
  const s = (await call(null, "GET", "/api/settings")).body as {
    banks: string[]
  }
  assert.ok(s.banks.includes("국민은행"))
  const bad = await admin(
    "/settings",
    {
      depositAccount: {
        bank: "없는은행",
        number: "123-456-789",
        holder: "대런패키징",
      },
    },
    undefined,
    undefined,
    "PATCH"
  )
  assert.equal(bad.status, 422)
  const other = await admin(
    "/settings",
    {
      depositAccount: {
        bank: "기타: 저축은행",
        number: "123-456-789",
        holder: "대런패키징",
      },
    },
    undefined,
    undefined,
    "PATCH"
  )
  assert.equal(other.status, 200, other.text)
})

test("예금주는 30자까지(계약 BankAccount.holder · 어드민 보고 5-1)", async () => {
  const patch = (holder: string) =>
    admin(
      "/settings",
      { depositAccount: { bank: "국민은행", number: "123-456-789", holder } },
      undefined,
      undefined,
      "PATCH"
    )
  const ok = await patch("가".repeat(30))
  assert.equal(ok.status, 200, ok.text)
  assert.equal((await patch("가".repeat(31))).status, 422)
})
