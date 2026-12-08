// 비밀번호 다시 확인(계약 1.9.0 · 손 시험 ⑤) — 맞으면 그 세션에 10분 · 비밀번호 변경 · 담당자 정보 변경은 그 안에서만(아니면 403 REAUTH_REQUIRED · 차례 401 → 403 → 400)
// 틀린 비밀번호는 로그인과 같은 셈(login_fails · 5번 · 5분 · 결정 9절 2) · 세금계산서 정보 저장 · 계정 읽기는 막지 않음(9절 4)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, useShop } from "./shop-helpers.ts"

const { app, call, reset } = await useShop()
const EMAIL = "hanbit@example.com"
const PASSWORD = "test1234"
const MANAGER = {
  name: "김담당",
  phone: "010-1234-5678",
  email: "manager@example.com",
}

beforeEach(async () => {
  await reset()
})

/** 로그인(실제 세션 — 시험 로그인과 다른 쿠키) → 쿠키 */
async function login(password = PASSWORD) {
  const r = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password }),
  })
  return {
    status: r.status,
    cookie: (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
    body: (await r.json()) as { code?: string; retryAfter?: number },
  }
}
/** 쿠키로 부르기 */
async function as(
  cookie: string,
  method: string,
  path: string,
  body?: unknown
) {
  const r = await app.request(path, {
    method,
    headers: { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await r.text()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다
  return { status: r.status, body: (text ? JSON.parse(text) : null) as any }
}
const setClock = (at: string | null) =>
  call(null, "POST", "/api/review/clock", { at })
const clockNow = async () =>
  Date.parse((await call(null, "GET", "/api/review/clock")).body.now as string)

test("손님 — 확인 상태 · 확인 둘 다 401", async () => {
  assert.equal((await call(null, "GET", "/api/me/reauth")).status, 401)
  const r = await call(null, "POST", "/api/me/reauth", { password: PASSWORD })
  assert.equal(r.status, 401)
  assert.equal(r.body.code, "UNAUTHORIZED")
})

test("확인 전 — until null · 두 쓰기 403 REAUTH_REQUIRED(본문이 틀려도 403이 먼저) · 계정 읽기 · 세금계산서 저장은 그대로", async () => {
  const s = await call(H, "GET", "/api/me/reauth")
  assert.equal(s.status, 200)
  assert.deepEqual(s.body, { until: null })
  for (const [path, body] of [
    ["/api/me/profile", { manager: MANAGER }],
    ["/api/me/profile", { manager: { name: "" } }],
    ["/api/me/password", { next: "newpass1234" }],
    ["/api/me/password", {}],
  ] as const) {
    const r = await call(H, "POST", path, body)
    assert.equal(r.status, 403, `${path} ${JSON.stringify(body)}`)
    assert.equal(r.body.code, "REAUTH_REQUIRED")
    assert.match(r.type, /problem\+json/)
  }
  assert.equal((await call(H, "GET", "/api/me")).status, 200)
  const tax = await call(H, "POST", "/api/me/tax-info", {
    companyName: "한빛상사",
    bizNo: "1234567890",
    ceo: "홍길동",
    businessType: "도소매",
    businessItem: "공구",
    email: "tax@example.com",
  })
  assert.equal(tax.status, 200)
})

test("확인 — 본문 틀림 400 · 틀린 비밀번호 401 WRONG_PASSWORD · 맞으면 200 until = 지금 + 10분 · GET이 같은 값", async () => {
  assert.equal((await call(H, "POST", "/api/me/reauth", {})).status, 400)
  const wrong = await call(H, "POST", "/api/me/reauth", {
    password: "nope1234",
  })
  assert.equal(wrong.status, 401)
  assert.equal(wrong.body.code, "WRONG_PASSWORD")
  const at = "2026-11-08T03:00:00.000Z"
  await setClock(at)
  try {
    const r = await call(H, "POST", "/api/me/reauth", { password: PASSWORD })
    assert.equal(r.status, 200)
    assert.equal(r.body.until, "2026-11-08T03:10:00.000Z")
    assert.deepEqual((await call(H, "GET", "/api/me/reauth")).body, r.body)
  } finally {
    await setClock(null)
  }
})

test("확인 뒤 — 본문 틀림 400 · 담당자 정보 200 · 비밀번호 { next } 204 → 새 비밀번호로 로그인 · 10분 + 1초면 403 · until null", async () => {
  const ok = await call(H, "POST", "/api/me/reauth", { password: PASSWORD })
  assert.equal(ok.status, 200)
  assert.equal(
    (
      await call(H, "POST", "/api/me/profile", {
        manager: { ...MANAGER, email: "x" },
      })
    ).status,
    400
  )
  const p = await call(H, "POST", "/api/me/profile", { manager: MANAGER })
  assert.equal(p.status, 200)
  assert.deepEqual(p.body.manager, MANAGER)
  assert.equal(
    (await call(H, "POST", "/api/me/password", { next: "short" })).status,
    400
  )
  const c = await call(H, "POST", "/api/me/password", { next: "newpass1234" })
  assert.equal(c.status, 204)
  assert.equal((await login("newpass1234")).status, 200)
  assert.equal((await login(PASSWORD)).status, 401)

  await setClock(new Date(Date.parse(ok.body.until) + 1000).toISOString())
  try {
    const late = await call(H, "POST", "/api/me/password", {
      next: "again12345",
    })
    assert.equal(late.status, 403)
    assert.equal(late.body.code, "REAUTH_REQUIRED")
    assert.deepEqual((await call(H, "GET", "/api/me/reauth")).body, {
      until: null,
    })
  } finally {
    await setClock(null)
  }
})

test("확인은 그 세션에만 — 다른 세션(새 로그인)은 확인 안 됨 · 로그아웃하면 그 세션째 사라짐", async () => {
  const a = await login()
  assert.equal(a.status, 200)
  assert.equal(
    (await as(a.cookie, "POST", "/api/me/reauth", { password: PASSWORD }))
      .status,
    200
  )
  const b = await login()
  assert.deepEqual((await as(b.cookie, "GET", "/api/me/reauth")).body, {
    until: null,
  })
  assert.equal(
    (await as(b.cookie, "POST", "/api/me/profile", { manager: MANAGER }))
      .status,
    403
  )
  assert.equal(
    (await as(a.cookie, "POST", "/api/me/profile", { manager: MANAGER }))
      .status,
    200
  )
  assert.equal((await as(a.cookie, "POST", "/api/auth/logout")).status, 204)
  assert.equal((await as(a.cookie, "GET", "/api/me/reauth")).status, 401)
})

test("시도 셈은 로그인과 같이 — 다섯째 틀림 429 · 그때 로그인도 429 · 막힌 동안 맞아도 429 · 5분 지나 맞으면 셈을 지움", async () => {
  const start = await clockNow()
  await setClock(new Date(start).toISOString())
  try {
    for (let i = 1; i <= 4; i++) {
      const r = await call(H, "POST", "/api/me/reauth", {
        password: "nope1234",
      })
      assert.equal(r.status, 401, `${i}번째`)
    }
    const fifth = await call(H, "POST", "/api/me/reauth", {
      password: "nope1234",
    })
    assert.equal(fifth.status, 429)
    assert.equal(fifth.body.code, "TOO_MANY_ATTEMPTS")
    assert.ok(fifth.body.retryAfter > 0)
    const l = await login()
    assert.equal(l.status, 429)
    assert.equal(l.body.code, "TOO_MANY_ATTEMPTS")
    const blocked = await call(H, "POST", "/api/me/reauth", {
      password: PASSWORD,
    })
    assert.equal(blocked.status, 429)

    await setClock(new Date(start + 6 * 60_000).toISOString())
    assert.equal(
      (await call(H, "POST", "/api/me/reauth", { password: PASSWORD })).status,
      200
    )
    // 셈이 지워졌다 — 한 번 틀려도 401(429 아님)
    assert.equal((await login("nope1234")).status, 401)
  } finally {
    await setClock(null)
  }
})

test("로그인에서 틀린 넷 + 다시 확인에서 하나 = 다섯 → 429", async () => {
  for (let i = 0; i < 4; i++)
    assert.equal((await login("nope1234")).status, 401)
  const r = await call(H, "POST", "/api/me/reauth", { password: "nope1234" })
  assert.equal(r.status, 429)
})
