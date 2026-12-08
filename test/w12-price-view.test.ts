// 계약 1.13.0 가 · 나 — 어드민 상품별 가격 보기(visible · discontinued · unoffered — 겹치지 않고 합이 전체) · 줄의 판매 안 함 까닭(blockedBy)
// 7차 10: 「판매 가능」에 판매 중지가 섞여 사용자 웹 목록과 맞지 않았다 — visible은 웹 목록과 같은 집합
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

type Row = {
  productId: string
  offered: boolean
  discontinued: boolean
  blockedBy: string | null
}
const rows = async (only?: string): Promise<Row[]> => {
  const r = await admin(
    `/accounts/${H}/prices?size=100${only ? `&only=${only}` : ""}`
  )
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.items as Row[]
}
const ids = (xs: Row[]) => xs.map((x) => x.productId).sort()

test("세 보기는 겹치지 않고 합이 전체 · 뜻대로", async () => {
  // 판매 중지 하나 · 판매 제한 하나를 만든다(시드에 없을 수도 있어서)
  await sql`update products set discontinued = true where id = 'bx-0101'`
  await sql`update accounts set offer_all = true, offer_except = '{gl-0801}' where id = ${H}`
  const all = await rows()
  const visible = await rows("visible")
  const stopped = await rows("discontinued")
  const unoffered = await rows("unoffered")
  assert.equal(visible.length + stopped.length + unoffered.length, all.length)
  assert.deepEqual(
    ids([...visible, ...stopped, ...unoffered]),
    ids(all),
    "겹치지 않음"
  )
  assert.ok(visible.every((r) => r.offered && !r.discontinued))
  assert.ok(stopped.every((r) => r.discontinued))
  assert.ok(stopped.some((r) => r.productId === "bx-0101"))
  assert.ok(unoffered.every((r) => !r.offered && !r.discontinued))
  assert.ok(unoffered.some((r) => r.productId === "gl-0801"))
  // 옛 값은 그대로(판매 중지가 섞인다)
  assert.ok((await rows("offered")).some((r) => r.productId === "bx-0101"))
  assert.equal((await admin(`/accounts/${H}/prices?only=nope`)).status, 400)
})

test("visible = 그 거래처가 사용자 웹 목록에서 보는 상품", async () => {
  await sql`update products set discontinued = true where id = 'bx-0101'`
  const web = await call(H, "GET", "/api/products?size=48")
  assert.equal(web.status, 200, JSON.stringify(web.body))
  assert.deepEqual(
    (web.body.items as { id: string }[]).map((x) => x.id).sort(),
    ids(await rows("visible"))
  )
})

test("blockedBy — 판매 제한 · 분류 밖 · 공개 대상 밖 · 판매 가능이면 null", async () => {
  await sql`update accounts set offer_all = true, offer_except = '{gl-0801}' where id = ${H}`
  await sql`update products set audience = 'selected' where id = 'bd-0701'`
  const by = new Map((await rows()).map((r) => [r.productId, r]))
  assert.equal(by.get("gl-0801")?.blockedBy, "restricted")
  assert.equal(by.get("bd-0701")?.blockedBy, "audience")
  assert.ok(
    [...by.values()].every((r) => (r.blockedBy === null) === r.offered),
    "판매 가능 ⇔ null"
  )
  await sql`update accounts set offer_all = false, offer_categories = '{box}' where id = ${H}`
  const cat = new Map((await rows()).map((r) => [r.productId, r]))
  assert.equal(cat.get("gl-0801")?.blockedBy, "out_of_category", "분류가 먼저")
  assert.equal(cat.get("bd-0701")?.blockedBy, "out_of_category")
})
