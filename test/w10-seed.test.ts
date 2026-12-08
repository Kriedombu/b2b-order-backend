// 계약 1.10.0 시드 — 사용자 웹 목 데이터(1.10.0)의 새 칸이 DB로 들어가 계약 응답에 그대로 보이는가
// 정지 acc-gaon · 탈퇴 acc-sora · 우편번호 · 「고른 거래처만」 tp-0330(다온만) · 견적 qt-06 거절 · qt-07 2차(앞 판 552,200) · qt-08 거둠
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { D, H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)

test("계정 — 우편번호 · 정지(사유) · 탈퇴 계정은 로그인 403", async () => {
  const me = (await call(H, "GET", "/api/me")).body
  assert.equal(me.company.zip, "10010")
  // 처음 신청일(1.10.0 F가-21 — Me.appliedAt) — 목 signups.appliedAt(한빛 210일 전)
  assert.ok(me.appliedAt, "신청일이 비었다")
  const days = (Date.now() - Date.parse(me.appliedAt)) / 86_400_000
  assert.ok(Math.abs(days - 210) < 2, `신청일 ${me.appliedAt}`)
  const gaon = await admin("/accounts/acc-gaon")
  assert.equal(gaon.status, 200, gaon.text)
  assert.equal(gaon.body.status, "suspended")
  assert.match(gaon.body.suspension.reason, /대금 연체/)
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "sora@example.com", password: "test1234" }),
  })
  assert.equal(login.status, 403)
})

test("상품 tp-0330 — 다온만 봄", async () => {
  assert.equal((await call(D, "GET", "/api/products/tp-0330")).status, 200)
  assert.equal((await call(H, "GET", "/api/products/tp-0330")).status, 404)
})

test("견적 — qt-06 거절 사유 · qt-07 2차 · 앞 판 552,200 · 답 · 보낸 날 · qt-08 거둠", async () => {
  const q6 = (await call(H, "GET", "/api/quotes/qt-06")).body
  assert.equal(q6.status, "rejected")
  assert.ok(q6.rejectReason)
  const q7 = (await call(H, "GET", "/api/quotes/qt-07")).body
  assert.equal(q7.revision, 2)
  assert.equal(q7.previousTotal, 552200)
  assert.equal(q7.total, 522500)
  assert.ok(q7.reply)
  assert.ok(q7.offeredAt)
  assert.equal(
    (await call(H, "GET", "/api/quotes/qt-08")).body.status,
    "withdrawn"
  )
})

test("전환된 견적의 전환 시각(마-06) — 시드가 그 주문의 접수 시각으로 채움(qt-03)", async () => {
  const items = (await admin("/quotes?status=converted")).body.items as {
    id: string
    orderId: string | null
    convertedAt: string | null
  }[]
  const q3 = items.find((q) => q.id === "qt-03")!
  assert.ok(q3.convertedAt, "전환 시각이 비었다")
  const o = await admin(`/orders/${q3.orderId}`)
  assert.equal(q3.convertedAt, o.body.placedAt)
})
