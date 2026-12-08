// 조회 감사 겹침 창 30분(6차 고침 28 · 전에는 10초) — account.view · signup.view · order.view
// 같은 사람 · 같은 대상을 30분 안에 다시 열면 한 줄 · 30분이 지나면 새 줄 · 다른 사람은 따로
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, PENDING, adminCaller, useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()
const admin = adminCaller(app)
const operator = adminCaller(app, "operator@example.com")

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

const rows = async (action: string, id: string) =>
  (
    await sql<{ n: number }[]>`
      select count(*)::int as n from audit_log where action = ${action} and target_id = ${id}`
  )[0]!.n
/** 그 대상의 마지막 조회 줄을 ms만큼 앞으로 */
const age = (action: string, id: string, ms: number) => sql`
  update audit_log set at = at - make_interval(secs => ${ms / 1000})
  where n = (select max(n) from audit_log where action = ${action} and target_id = ${id})`

for (const [action, path, id] of [
  ["account.view", `/accounts/${H}`, H],
  ["signup.view", `/signups/${PENDING}`, PENDING],
  ["order.view", "/orders/or-01", "or-01"],
] as const)
  test(`${action} — 11초 · 29분 뒤 다시 열어도 한 줄 · 31분 뒤면 새 줄 · 운영자는 따로`, async () => {
    const open = async () => assert.equal((await admin(path)).status, 200)
    await open()
    assert.equal(await rows(action, id), 1)
    await age(action, id, 11_000) // 옛 창(10초)이면 새 줄이었다
    await open()
    assert.equal(await rows(action, id), 1)
    await age(action, id, 29 * 60_000)
    await open()
    assert.equal(await rows(action, id), 1)
    await age(action, id, 2 * 60_000) // 마지막 줄이 31분 전
    await open()
    assert.equal(await rows(action, id), 2)
    if (action !== "account.view") return
    // 다른 사람 — 운영자가 열면 따로 한 줄(거래처 상세는 운영자도 연다)
    assert.equal((await operator(path)).status, 200)
    assert.equal(await rows(action, id), 3)
  })
