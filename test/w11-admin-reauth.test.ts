// 계약 1.11.0 사 — 어드민 비밀번호 다시 확인 10분(고침 26)
// 내려받기에서 비밀번호가 맞으면 이 세션에 10분 창 · 창 안이면 password 없이 · 밖이면 403 REAUTH_REQUIRED · 틀리면 422(창 안 열림)
import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"

import { useShop } from "./shop-helpers.ts"

const { app, call } = await useShop()
const PW = "admin1234"

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
afterEach(async () => {
  await call(null, "POST", "/api/review/clock", {})
})

async function cookie() {
  const r = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com" }),
  })
  return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}
const post = (c: string, path: string, body: object) =>
  app.request(`/api/admin${path}`, {
    method: "POST",
    headers: { cookie: c, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
const me = async (c: string) =>
  (await (
    await app.request("/api/admin/me", { headers: { cookie: c } })
  ).json()) as { reauthUntil: string | null }

test("창이 없으면 비밀번호 없이 403 REAUTH_REQUIRED · 내 정보 reauthUntil null", async () => {
  const c = await cookie()
  assert.equal((await me(c)).reauthUntil, null)
  for (const path of ["/audit/export", "/excel/orders"]) {
    const r = await post(c, path, {})
    assert.equal(r.status, 403, path)
    assert.equal(((await r.json()) as { code: string }).code, "REAUTH_REQUIRED")
  }
})

test("비밀번호가 맞으면 창이 열려 10분 안에는 비밀번호 없이 · 다른 내려받기도", async () => {
  const c = await cookie()
  const first = await post(c, "/audit/export", { password: PW })
  assert.equal(first.status, 200)
  const until = (await me(c)).reauthUntil
  assert.ok(until, "창이 안 열렸다")
  assert.ok(Date.parse(until) - Date.now() > 9 * 60_000)
  assert.equal((await post(c, "/audit/export", {})).status, 200)
  assert.equal((await post(c, "/excel/orders", {})).status, 200)
})

test("10분이 지나면 다시 403 · 다른 세션에는 창이 없음", async () => {
  const c = await cookie()
  assert.equal((await post(c, "/excel/orders", { password: PW })).status, 200)
  const other = await cookie()
  assert.equal((await post(other, "/excel/orders", {})).status, 403)
  await call(null, "POST", "/api/review/clock", { shiftDays: 11 / 1440 })
  assert.equal((await me(c)).reauthUntil, null)
  assert.equal((await post(c, "/excel/orders", {})).status, 403)
})

test("틀린 비밀번호는 422 password · 창을 열지 않음 · 글이 아니면 400", async () => {
  const c = await cookie()
  const r = await post(c, "/audit/export", { password: "틀림" })
  assert.equal(r.status, 422)
  assert.equal(
    ((await r.json()) as { errors: { field: string }[] }).errors[0]!.field,
    "password"
  )
  assert.equal((await me(c)).reauthUntil, null)
  assert.equal((await post(c, "/audit/export", { password: 1 })).status, 400)
})
