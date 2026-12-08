// W8 개선 — 세션 · 인증(합본 R21 · O3 · 정책 ① 2026-11-10)
// R21 비밀번호를 바꾸면 그 세션만 남기고 다른 세션은 끊는다 · O3 재설정 메일은 살아 있는 링크가 셋이면 더 보내지 않는다(응답은 늘 202)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { useShop } from "./shop-helpers.ts"

const { app, call, reset, sql } = await useShop()
const EMAIL = "hanbit@example.com"
const PASSWORD = "test1234"

beforeEach(async () => {
  await reset()
})

async function login() {
  const r = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  assert.equal(r.status, 200, await r.clone().text())
  return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}
const as = (cookie: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

test("R21 비밀번호 변경 — 바꾼 세션은 남고(다시 확인 창도) 다른 기기 세션은 401", async () => {
  const a = await login()
  const b = await login()
  assert.equal(
    (await as(a, "POST", "/api/me/reauth", { password: PASSWORD })).status,
    200
  )
  const changed = await as(a, "POST", "/api/me/password", {
    next: "new-pass-1234",
  })
  assert.equal(changed.status, 204, await changed.text())
  assert.equal((await as(a, "GET", "/api/me")).status, 200)
  assert.equal((await as(b, "GET", "/api/me")).status, 401)
  // 바꾼 세션의 다시 확인 창은 그대로 — 곧이어 담당자 정보도 바꿀 수 있다
  const again = await as(a, "POST", "/api/me/password", {
    next: "new-pass-5678",
  })
  assert.equal(again.status, 204)
  // 되돌림(다른 시험이 같은 비밀번호를 쓴다 — 리셋이 비밀번호를 되돌리는지 모르므로)
  await as(a, "POST", "/api/me/password", { next: PASSWORD })
})

test("O3 재설정 요청 — 같은 이메일로 다섯 번 → 응답은 모두 202 · 메일은 셋까지", async () => {
  await sql`delete from password_reset_tokens`
  const before = (
    (await call(null, "GET", "/api/review/mails")).body as { to: string }[]
  ).filter((m) => m.to === EMAIL).length
  for (let i = 0; i < 5; i++) {
    const r = await call(null, "POST", "/api/password-reset/request", {
      email: EMAIL,
    })
    assert.equal(r.status, 202)
  }
  const after = (
    (await call(null, "GET", "/api/review/mails")).body as { to: string }[]
  ).filter((m) => m.to === EMAIL).length
  assert.equal(after - before, 3)
})
