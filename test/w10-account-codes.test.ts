// 계약 1.10.0 계정(변경안 3절) — 새 거절 글(웹 문구 원본 2c5310a)이 들어온 몫: 정지 · 탈퇴 계정 로그인 403(8-① · 정책 ⑫) · 정지 계정 연산 403 · 가입 신청 취소(정책 ⑬)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { D, H, PENDING, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const PASSWORD = "test1234"

/** 새 세션 하나로 부르는 함수 — 신청 취소는 그 계정 세션을 지우므로(도우미 call은 쿠키를 한 번 받아 다시 쓴다) 시험마다 새로 받는다 */
async function freshSession(user: string) {
  const login = await app.request("/api/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: user }),
  })
  assert.equal(login.status, 204)
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  return async (method: string, path: string, body?: unknown, key?: string) => {
    const r = await app.request(path, {
      method,
      headers: {
        cookie,
        "content-type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await r.text()
    return { status: r.status, text, body: text ? JSON.parse(text) : null }
  }
}

async function login(email: string, password = PASSWORD) {
  const r = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  })
  const text = await r.text()
  return {
    status: r.status,
    text,
    body: text ? JSON.parse(text) : null,
    cookie: r.headers.get("set-cookie"),
  }
}

test("정지 계정 연산 403 ACCOUNT_SUSPENDED — 세션이 남은 경합 몫(장바구니 · 문의) · getMe는 status suspended 그대로(계약 머리 설명)", async () => {
  // 정지 연산은 세션을 지운다 — 같은 순간에 남은 세션을 흉내 내려고 상태만 바꾼다
  await call(D, "GET", "/api/me")
  await sql`update accounts set status = 'suspended' where id = ${D}`
  const cart = await call(D, "GET", "/api/cart")
  assert.equal(cart.status, 403, cart.text)
  assert.equal(cart.body.code, "ACCOUNT_SUSPENDED")
  const inquiries = await call(D, "GET", "/api/inquiries")
  assert.equal(inquiries.status, 403, inquiries.text)
  assert.equal(inquiries.body.code, "ACCOUNT_SUSPENDED")
  const me = await call(D, "GET", "/api/me")
  assert.equal(me.status, 200, me.text)
  assert.equal(me.body.status, "suspended")
})

test("로그인 — 정지 계정은 비밀번호가 맞으면 403 ACCOUNT_SUSPENDED(세션 없음) · 틀리면 401", async () => {
  await sql`update accounts set status = 'suspended' where id = ${D}`
  const r = await login("dawon@example.com")
  assert.equal(r.status, 403, r.text)
  assert.equal(r.body.code, "ACCOUNT_SUSPENDED")
  assert.equal(r.cookie, null)
  assert.equal((await login("dawon@example.com", "wrong-pass")).status, 401)
})

test("가입 신청 취소(⑬) — 승인 거래처 409 NOT_PENDING · 승인 대기는 204(쿠키 지움 · 탈퇴) · 그 계정 로그인은 비밀번호가 맞을 때만 403 ACCOUNT_WITHDRAWN", async () => {
  const approved = await call(
    H,
    "POST",
    "/api/signup/cancel",
    undefined,
    "sc-h"
  )
  assert.equal(approved.status, 409, approved.text)
  assert.equal(approved.body.code, "NOT_PENDING")
  const pending = await freshSession(PENDING)
  const r = await pending("POST", "/api/signup/cancel", undefined, "sc-1")
  assert.equal(r.status, 204, r.text)
  const [a] = await sql<
    { status: string }[]
  >`select status from accounts where id = ${PENDING}`
  assert.equal(a!.status, "withdrawn")
  assert.equal((await pending("GET", "/api/me")).status, 401)
  const gone = await login("saebom@example.com")
  assert.equal(gone.status, 403, gone.text)
  assert.equal(gone.body.code, "ACCOUNT_WITHDRAWN")
  assert.equal(gone.cookie, null)
  // 비밀번호가 틀리면 계정이 있는지 드러내지 않는다(정책 ⑫)
  assert.equal((await login("saebom@example.com", "wrong-pass")).status, 401)
})

// ── 웹 1.10.0 보고 6절에서 넘겨받은 것(2026-11-13) ──

test("탈퇴한 이메일 · 사업자등록번호로 다시 가입 됨(결정 ⑨ · 웹 보고 6-3)", async () => {
  const [a] = await sql<
    { email: string; biz_no: string }[]
  >`select email, biz_no from accounts where id = ${PENDING}`
  const pending = await freshSession(PENDING)
  const cancel = await pending("POST", "/api/signup/cancel", undefined, "sc-re")
  assert.equal(cancel.status, 204, cancel.text)
  const settings = (await call(null, "GET", "/api/settings")).body as {
    documents: { doc: string; version: string }[]
  }
  const form = new FormData()
  form.append(
    "file",
    new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1])], "c.jpg", {
      type: "image/jpeg",
    })
  )
  const file = (await (
    await app.request("/api/uploads", { method: "POST", body: form })
  ).json()) as { id: string }
  const r = await app.request("/api/signup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: a!.email,
      password: "test12345",
      company: {
        name: "다시 가입",
        bizNo: a!.biz_no,
        ceo: "대표",
        address: "서울시 견본로 1",
        phone: "02-000-0000",
        zip: "04524",
      },
      manager: {
        name: "담당",
        phone: "010-0000-0000",
        email: "re@example.com",
      },
      bizCertFileId: file.id,
      agreements: settings.documents.map((d) => ({
        doc: d.doc,
        version: d.version,
      })),
    }),
  })
  assert.equal(r.status, 201, await r.text())
})

test("정지 세션은 탈퇴 · 다시 신청 · 신청 취소도 403 ACCOUNT_SUSPENDED(계약 머리 · 웹 보고 6-4)", async () => {
  await call(D, "GET", "/api/me")
  await sql`update accounts set status = 'suspended' where id = ${D}`
  for (const [path, body] of [
    ["/api/me/withdraw", { password: PASSWORD }],
    ["/api/signup/resubmit", {}],
    ["/api/signup/cancel", undefined],
  ] as const) {
    const r = await call(D, "POST", path, body)
    assert.equal(r.status, 403, `${path} ${r.text}`)
    assert.equal(r.body.code, "ACCOUNT_SUSPENDED", path)
  }
})

test("신청 취소를 같은 키로 다시 보내면 처음 결과 204(세션 범위 · 웹 보고 6-5)", async () => {
  const pending = await freshSession(PENDING)
  const first = await pending(
    "POST",
    "/api/signup/cancel",
    undefined,
    "sc-twice"
  )
  assert.equal(first.status, 204, first.text)
  const again = await pending(
    "POST",
    "/api/signup/cancel",
    undefined,
    "sc-twice"
  )
  assert.equal(again.status, 204, again.text)
})

test("회사 연락처 고치기도 키를 기억 — 같은 키 · 다른 본문은 422(웹 보고 6-5)", async () => {
  assert.equal(
    (await call(H, "POST", "/api/me/reauth", { password: PASSWORD })).status,
    200
  )
  const body = {
    phone: "031-123-4567",
    zip: "13494",
    address: "경기도 견본로 9",
  }
  const r = await call(H, "PATCH", "/api/me/company", body, "uc-1")
  assert.equal(r.status, 200, r.text)
  const reused = await call(
    H,
    "PATCH",
    "/api/me/company",
    { ...body, zip: "13495" },
    "uc-1"
  )
  assert.equal(reused.status, 422, reused.text)
  assert.equal(reused.body.code, "IDEMPOTENCY_KEY_REUSED")
})
