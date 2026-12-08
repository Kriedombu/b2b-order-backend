// 표면별 공유 비밀(W7 D4 나 · H-8) — 사용자 웹 비밀은 /api/admin/* 밖만, 어드민 비밀은 /api/admin/*만. 설정은 앱을 불러오기 전에(src/app.ts가 불러올 때 읽는다)
import assert from "node:assert/strict"
import { test } from "node:test"

import { useTestDb } from "./helpers.ts"

const WEB = "w".repeat(40)
const ADMIN = "a".repeat(40)
process.env.INTERNAL_SECRET_WEB = WEB
process.env.INTERNAL_SECRET_ADMIN = ADMIN
const { app } = await useTestDb()

const call = (path: string, secret?: string, init: RequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(secret ? { "x-internal-secret": secret } : {}),
    },
  })

/** 세션 없이 부르면 연산이 401로 답하는 어드민 주소 — 로그인 시도 셈(429)을 건드리지 않게 로그인은 부르지 않는다 */
const ADMIN_ME = "/api/admin/me"

test("사용자 웹 비밀 — 사용자 경로는 통과 · /api/admin/*은 403 DIRECT_ACCESS", async () => {
  assert.equal((await call("/api/settings", WEB)).status, 200)
  for (const p of [ADMIN_ME, "/api/admin"]) {
    const res = await call(p, WEB)
    assert.equal(res.status, 403, p)
    const text = await res.text()
    assert.equal((JSON.parse(text) as { code?: string }).code, "DIRECT_ACCESS")
    assert.ok(!text.includes(WEB) && !text.includes(ADMIN))
  }
})

test("어드민 비밀 — /api/admin/*은 통과 · 사용자 경로는 403", async () => {
  // 통과하면 연산이 답한다(세션 없음 401)
  assert.equal((await call(ADMIN_ME, ADMIN)).status, 401)
  for (const p of ["/api/settings", "/api/products", "/api/adminx"])
    assert.equal((await call(p, ADMIN)).status, 403, p)
})

test("머리글이 없거나 틀리면 두 표면 모두 403 · /health는 머리글 없이", async () => {
  for (const p of ["/api/settings", ADMIN_ME])
    for (const s of [undefined, "x".repeat(40)])
      assert.equal((await call(p, s)).status, 403, `${p} ${s}`)
  assert.equal((await app.request("/health")).status, 200)
})

test("퍼센트 인코딩으로 표면을 비켜 가지 못한다 — 풀린 경로로 표면을 고른다", async () => {
  // 사용자 웹 비밀로 「/api/%61dmin/…」 → 어드민 표면이라 403
  assert.equal((await call("/api/%61dmin/me", WEB)).status, 403)
  // 어드민 비밀이면 표면은 지나도 퍼센트 막이가 404
  assert.equal((await call("/api/%61dmin/me", ADMIN)).status, 404)
})
