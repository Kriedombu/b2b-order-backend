// 6차 고침 10 — 거래 알림은 담당자(「알림 받을 이메일」) · 비밀번호 재설정은 로그인 이메일
// 시드는 두 주소가 같아서 시험이 먼저 담당자 주소를 바꾼다
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, SHIP, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql, agreed } = await useShop()
const admin = adminCaller(app)
const NOTICE = "notice-hanbit@example.com"
const LOGIN = "hanbit@example.com"

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
  await sql`update accounts set manager_email = ${NOTICE} where id = ${H}`
})

const lastMail = async () =>
  (
    (await call(null, "GET", "/api/review/mails")).body as {
      to: string
      subject: string
    }[]
  ).at(-1)!

test("주문 접수 메일 → 담당자 이메일", async () => {
  await call(H, "POST", "/api/cart/lines/ml-0310/remove")
  await call(H, "POST", "/api/cart/lines/tp-0299/remove")
  const cart = (await call(H, "GET", "/api/cart")).body
  const r = await call(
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
      agreements: await agreed(),
    },
    "mt-1"
  )
  assert.equal(r.status, 201, r.text)
  const m = await lastMail()
  assert.equal(m.to, NOTICE, m.subject)
})

test("견적서 도착 · 견적 거절 메일 → 담당자 이메일", async () => {
  const offered = await app.request("/api/review/staff/quotes/qt-05/offer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      lines: [
        { productId: "tp-0301", quotedPackPrice: 35000 },
        { productId: "tp-0299", quotedPackPrice: 34000 },
      ],
      validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString(),
    }),
  })
  assert.equal(offered.status, 204)
  assert.equal((await lastMail()).to, NOTICE)
  const list = (await admin(`/quotes?status=requested`)).body.items as {
    id: string
    accountId: string
  }[]
  const q = list.find((x) => x.accountId === H)
  assert.ok(q, "한빛의 요청된 견적이 시드에 없다")
  const r = await admin(
    `/quotes/${q.id}/reject`,
    { reason: "재고 부족으로 드리지 못합니다" },
    "mt-2"
  )
  assert.equal(r.status, 200, r.text)
  assert.equal((await lastMail()).to, NOTICE)
})

test("비밀번호 재설정 메일 → 로그인 이메일(계정 되찾기)", async () => {
  const r = await call(null, "POST", "/api/password-reset/request", {
    email: LOGIN,
  })
  assert.equal(r.status, 202)
  assert.equal((await lastMail()).to, LOGIN)
})

test("입금 확인 되돌리기 — 메일 · 감사 글은 「입금 대기」(무통장 · 판단 가)", async () => {
  const r = await admin(
    "/orders/or-04/status",
    { to: "awaiting_payment", from: "paid" },
    "mt-3"
  )
  assert.equal(r.status, 200, r.text)
  const m = (
    (await call(null, "GET", "/api/review/mails")).body as {
      body: string
    }[]
  ).at(-1)!
  assert.match(m.body, /입금 대기로 되돌렸습니다/)
  const audit = await admin("/audit?action=order.status&size=1")
  assert.match(audit.body.items[0].summary, /결제 완료 → 입금 대기/)
})

test("카드 결제 대기 주문 담당자 취소 — 감사 글 「결제 대기 → 취소(담당자)」(판단 가 · 어드민 보고)", async () => {
  const r = await admin(
    "/orders/or-03/cancel",
    { from: "awaiting_payment", reason: "거래처 전화 요청" },
    "mt-4"
  )
  assert.equal(r.status, 200, r.text)
  const audit = await admin("/audit?action=order.status&size=1")
  assert.match(audit.body.items[0].summary, /^결제 대기 → 취소\(담당자\)/)
})

test("담당자 취소 환불 계좌 은행 — 목록 밖 이름은 422 refundAccount · 목록 · 「기타: 이름」은 통과(결정 ⑭ · 컴포넌트 교차 점검 8)", async () => {
  const body = (bank: string) => ({
    from: "paid",
    reason: "거래처 전화 요청",
    refundAccount: { bank, number: "123456-78-901234", holder: "한빛물산" },
  })
  const bad = await admin("/orders/or-04/cancel", body("아무은행"), "mt-5")
  assert.equal(bad.status, 422, bad.text)
  assert.equal(bad.body.errors[0].field, "refundAccount")
  const ok = await admin(
    "/orders/or-04/cancel",
    body("기타: 새마을금고 본점"),
    "mt-6"
  )
  assert.equal(ok.status, 200, ok.text)
})
