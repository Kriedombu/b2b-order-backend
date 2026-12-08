// 계약 1.10.0 — 어드민 판정 표(smoke:api)를 백엔드에 붙여(2026-11-13) 찾은 것: 가입 신청 상세 우편번호 · 통계 내려받기 감사 글(어드민 목과 같은 글) ·
// 검토 상태 long의 일괄 등록 꼴(createdBy · priceSource admin) · 검토 상태 canceled(거래처가 취소한 신청 → 409 SIGNUP_CANCELED)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { adminCaller, useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)

test("가입 신청 상세에 company.zip(계약 AdminSignupDetail)", async () => {
  const r = await admin("/signups/acc-saebom")
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.company.zip, "18450")
})

test("통계 내려받기 감사 글 — 「통계를 내려받음 — 일 · 시작 ~ 끝」(어드민 목 stats.ts와 같은 글)", async () => {
  const r = await admin("/stats/export?unit=day")
  assert.equal(r.status, 200, r.text)
  const [last] = await sql<
    { summary: string }[]
  >`select summary from audit_log order by n desc limit 1`
  assert.match(
    last!.summary,
    /^통계를 내려받음 — 일 · \d{4}-\d{2}-\d{2} ~ \d{4}-\d{2}-\d{2}$/
  )
})

test("검토 상태 long — 주문 상세가 일괄 등록 꼴(createdBy 관리자 이름 · priceSource admin)", async () => {
  const r = await admin("/orders/or-04", undefined, undefined, "long")
  assert.equal(r.status, 200, r.text)
  assert.ok(r.body.createdBy)
  assert.equal(r.body.priceSource, "admin")
})

test("검토 상태 canceled — 가입 결정이 409 SIGNUP_CANCELED", async () => {
  const r = await admin(
    "/signups/acc-saebom/decide",
    { approve: true, grade: "B" },
    "dc-1",
    "canceled"
  )
  assert.equal(r.status, 409, r.text)
  assert.equal(r.body.code, "SIGNUP_CANCELED")
})

test("주문 CSV 상태 · 결제 상태 이름 — 무통장 대기는 「입금 대기」 · 카드 대기는 「결제 대기」(판단 가 · 어드민 후속 보고)", async () => {
  const r = await admin("/excel/orders", { password: "admin1234" })
  assert.equal(r.status, 200, r.text)
  const rows = r.text.split(/\r?\n/).map((l) => l.split(","))
  const head = rows[0]!.map((h) => h.replace(/^\uFEFF/, ""))
  const st = head.indexOf("상태")
  const pay = head.indexOf("결제 상태")
  const method = head.indexOf("결제 수단")
  assert.ok(st >= 0 && pay >= 0 && method >= 0, head.join("|"))
  const waiting = rows.filter(
    (c) => c[st] === "입금 대기" || c[st] === "결제 대기"
  )
  const card = waiting.filter((c) => c[method] === "카드")
  const transfer = waiting.filter((c) => c[method] === "무통장 입금")
  assert.ok(card.length && transfer.length, "시드에 카드 · 무통장 대기 주문")
  // 카드 대기 주문의 결제 상태는 결제 대기 · 결제 실패(시드 or-03) — 「입금 대기」만 아니면 된다
  for (const c of card) {
    assert.equal(c[st], "결제 대기")
    assert.notEqual(c[pay], "입금 대기")
  }
  for (const c of transfer)
    assert.deepEqual([c[st], c[pay]], ["입금 대기", "입금 대기"])
})
