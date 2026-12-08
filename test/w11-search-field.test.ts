// 계약 1.11.0 라 — 검색 칸 고르기(field · 기본 all = 전과 같음 · 연산 5)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

type Item = { id?: string; productId?: string }
const idsOf = (items: Item[]) => items.map((x) => x.id ?? x.productId)
const qs = (q: string, field?: string) =>
  `q=${encodeURIComponent(q)}${field ? `&field=${field}` : ""}`

test("웹 상품 — 고른 칸만 · all = 칸 없음 · 하이픈 없는 품번 · 틀린 칸 400", async () => {
  const web = async (q: string, field?: string) =>
    idsOf(
      (await call(null, "GET", `/api/products?size=48&${qs(q, field)}`)).body
        .items
    )
  assert.ok((await web("220", "spec")).includes("bx-0101"))
  assert.ok(!(await web("220", "name")).includes("bx-0101"))
  assert.ok(!(await web("박스", "sku")).length)
  assert.ok((await web("bx0101", "sku")).includes("bx-0101"))
  assert.deepEqual(await web("220", "all"), await web("220"))
  const bad = await call(null, "GET", `/api/products?${qs("박스", "price")}`)
  assert.equal(bad.status, 400)
})

test("어드민 상품 · 거래처 가격 탭 — 고른 칸만 · 틀린 칸 400", async () => {
  for (const base of [
    "/products?size=100&",
    `/accounts/${H}/prices?size=100&`,
  ]) {
    const ids = async (q: string, field?: string) =>
      idsOf((await admin(`${base}${qs(q, field)}`)).body.items)
    assert.ok((await ids("220", "spec")).includes("bx-0101"), base)
    assert.ok(!(await ids("220", "name")).includes("bx-0101"), base)
    assert.ok((await ids("bx0101", "sku")).includes("bx-0101"), base)
    assert.deepEqual(await ids("220", "all"), await ids("220"), base)
    assert.equal((await admin(`${base}${qs("박스", "x")}`)).status, 400, base)
  }
})

test("어드민 거래처 — 상호 · 사업자등록번호 · 담당자 · 이메일 · 틀린 칸 400", async () => {
  const ids = async (q: string, field?: string) =>
    idsOf((await admin(`/accounts?size=100&${qs(q, field)}`)).body.items)
  assert.deepEqual(await ids("김하나", "manager"), [H])
  assert.deepEqual(await ids("김하나", "company"), [])
  assert.deepEqual(await ids("9998101", "bizNo"), [H])
  assert.deepEqual(await ids("9998101", "company"), [])
  assert.deepEqual(await ids("99", "bizNo"), [], "숫자 3자 미만")
  assert.deepEqual(await ids("hanbit@", "email"), [H])
  assert.deepEqual(await ids("hanbit@", "manager"), [])
  assert.deepEqual(await ids("한빛", "all"), await ids("한빛"))
  assert.equal((await admin(`/accounts?${qs("한빛", "phone")}`)).status, 400)
})

test("어드민 가입 신청 — 같은 칸 규칙", async () => {
  const ids = async (q: string, field?: string) =>
    idsOf((await admin(`/signups?size=100&${qs(q, field)}`)).body.items)
  assert.deepEqual(await ids("정새봄", "manager"), ["acc-saebom"])
  assert.deepEqual(await ids("정새봄", "company"), [])
  assert.deepEqual(await ids("새봄포장", "company"), ["acc-saebom"])
  assert.equal((await admin(`/signups?${qs("새봄", "phone")}`)).status, 400)
})
