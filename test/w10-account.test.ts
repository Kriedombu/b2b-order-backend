// 계약 1.10.0 계정(변경안 3절) — 새 거절 글이 필요 없는 몫: 우편번호 · 전화 꼴 · 신청일 · 회사 연락처 고치기 · 승인 때 할인율 · 탈퇴 건수 · 정지 · 해제 · 등록증 다시 보기
// 정지 · 탈퇴 계정 로그인 403 · 정지 계정 연산 403 · 신청 취소는 웹 문구 원본(새 코드 글)을 받은 뒤 w10-account-codes.test.ts
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { D, H, PENDING, SHIP, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, cookieOf, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)
const operator = adminCaller(app, "operator@example.com")
const PASSWORD = "test1234"

function bizNo(front9: string): string {
  const w = [1, 3, 7, 1, 3, 7, 1, 3, 5]
  const d = [...front9].map(Number)
  let sum = d.reduce((s, x, i) => s + x * w[i]!, 0)
  sum += Math.floor((d[8]! * 5) / 10)
  return front9 + String((10 - (sum % 10)) % 10)
}
async function upload() {
  const form = new FormData()
  form.append(
    "file",
    new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1])], "c.jpg", {
      type: "image/jpeg",
    })
  )
  const r = await app.request("/api/uploads", { method: "POST", body: form })
  return ((await r.json()) as { id: string }).id
}
async function signup(n: number, company: Record<string, unknown>) {
  const settings = (await (await app.request("/api/settings")).json()) as {
    documents: { doc: string; version: string }[]
  }
  return app.request("/api/signup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: `w10-${n}@example.com`,
      password: "test12345",
      company: {
        name: `시험 ${n}`,
        bizNo: bizNo(`82${String(n).padStart(7, "0")}`),
        ceo: "대표",
        address: "서울시 견본로 1",
        phone: "02-000-0000",
        zip: "04524",
        ...company,
      },
      manager: {
        name: "담당",
        phone: "010-0000-0000",
        email: `w10m${n}@example.com`,
      },
      bizCertFileId: await upload(),
      agreements: settings.documents.map((d) => ({
        doc: d.doc,
        version: d.version,
      })),
    }),
  })
}

test("가입 — 우편번호 필수(없으면 400) · 전화 꼴(abc 400) · 신청일 · 우편번호가 Me에", async () => {
  await sql`delete from accounts where email like 'w10-%'`
  assert.equal((await signup(1, { zip: undefined })).status, 400)
  assert.equal((await signup(2, { phone: "abc" })).status, 400)
  const ok = await signup(3, {})
  const me = (await ok.json()) as {
    appliedAt: string | null
    company: { zip: string | null }
  }
  assert.equal(ok.status, 201)
  assert.ok(me.appliedAt)
  assert.equal(me.company.zip, "04524")
  await sql`delete from sessions where account_id in (select id from accounts where email like 'w10-%')`
  await sql`delete from accounts where email like 'w10-%'`
})

test("주문서 연락처 꼴(R06) — abc · <b>1</b>는 400", async () => {
  for (const phone of ["abc", "<b>1</b>"]) {
    const r = await call(H, "POST", "/api/orders", {
      source: { kind: "cart" },
      expectedLines: [],
      shipping: { ...SHIP, phone },
      payMethod: "transfer",
      expectedTotal: 0,
    })
    assert.equal(r.status, 400, `${phone} ${r.text}`)
  }
})

test("회사 연락처 고치기(8-②) — 다시 확인 전 403 · 상호를 보내면 400 · 세 칸은 바뀜", async () => {
  const body = {
    phone: "031-123-4567",
    zip: "13494",
    address: "경기도 성남시 견본로 9",
  }
  const before = await call(H, "PATCH", "/api/me/company", body)
  assert.equal(before.status, 403, before.text)
  assert.equal(
    (await call(H, "POST", "/api/me/reauth", { password: PASSWORD })).status,
    200
  )
  assert.equal(
    (await call(H, "PATCH", "/api/me/company", { ...body, name: "새 상호" }))
      .status,
    400
  )
  const r = await call(H, "PATCH", "/api/me/company", body)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.company.zip, "13494")
  assert.equal(r.body.company.phone, "031-123-4567")
})

test("승인 때 할인율(7-③) — 5%면 할인율 그대로 · 1.5는 422", async () => {
  const bad = await admin(
    `/signups/${PENDING}/decide`,
    { approve: true, discountRate: 1.5 },
    "sd-bad"
  )
  assert.equal(bad.status, 422, bad.text)
  const ok = await admin(
    `/signups/${PENDING}/decide`,
    { approve: true, discountRate: 0.05 },
    "sd-ok"
  )
  assert.equal(ok.status, 200, ok.text)
  const [a] = await sql<
    { discount_rate: string }[]
  >`select discount_rate from accounts where id = ${PENDING}`
  assert.equal(Number(a!.discount_rate), 0.05)
})

test("탈퇴 거절에 진행 중 주문 수(F가-17)", async () => {
  const r = await call(H, "POST", "/api/me/withdraw", { password: PASSWORD })
  assert.equal(r.status, 409, r.text)
  assert.equal(r.body.code, "HAS_ACTIVE_ORDERS")
  assert.ok(r.body.count >= 1)
})

test("정지 · 해제(8-①) — 운영자 403 · 정지하면 세션이 지워지고 목록 「정지」에 · 두 번 정지 409 · 해제 · 두 번 해제 409", async () => {
  const cookie = await cookieOf(D)
  assert.equal(
    (await operator(`/accounts/${D}/suspend`, { reason: "시험 정지" }, "ss-op"))
      .status,
    403
  )
  const s = await admin(
    `/accounts/${D}/suspend`,
    { reason: "잘못 승인" },
    "ss-1"
  )
  assert.equal(s.status, 200, s.text)
  assert.equal(s.body.status, "suspended")
  assert.equal(s.body.suspension.reason, "잘못 승인")
  const me = await app.request("/api/me", { headers: { cookie } })
  assert.equal(me.status, 401)
  const list = await admin("/accounts?status=suspended")
  assert.ok((list.body.items as { id: string }[]).some((x) => x.id === D))
  const again = await admin(
    `/accounts/${D}/suspend`,
    { reason: "또 정지" },
    "ss-2"
  )
  assert.equal(again.status, 409)
  assert.equal(again.body.code, "ALREADY_SUSPENDED")
  const r = await admin(`/accounts/${D}/resume`, {}, "rs-1")
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.status, "approved")
  assert.equal(r.body.suspension, null)
  const r2 = await admin(`/accounts/${D}/resume`, {}, "rs-2")
  assert.equal(r2.status, 409)
  assert.equal(r2.body.code, "NOT_SUSPENDED")
})

test("승인 거래처 등록증(8-③) — 운영자 403 · 최고 관리자 200 · 감사 기록 account.biz_cert", async () => {
  assert.equal((await operator(`/accounts/${H}/biz-cert`)).status, 403)
  const r = await admin(`/accounts/${H}/biz-cert`)
  assert.equal(r.status, 200)
  const [last] = await sql<
    { action: string }[]
  >`select action from audit_log order by n desc limit 1`
  assert.equal(last!.action, "account.biz_cert")
  const detail = await admin(`/accounts/${H}`)
  assert.ok("bizCert" in detail.body)
})
