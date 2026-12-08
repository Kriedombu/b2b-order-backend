// 계약 1.10.0 CSV 가져오기 엔진(변경안 2절) — 공급가 올리기(요청서 1-①) · 주문 일괄 등록(요청서 3 · 결정 ⑤ ⑥) · 공급가 내려받기
// 엔진: 만든 관리자만(403 IMPORT_FORBIDDEN) · 오류 줄 있으면 409 UPLOAD_HAS_ERRORS · 지문(판 번호 · 재고)이 바뀌면 409 UPLOAD_STALE · CP949 파일 · 물리 줄 번호
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)
const operator = adminCaller(app, "operator@example.com")

async function cookie(email: string) {
  const r = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  })
  return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}
async function upload(
  path: string,
  bytes: Uint8Array,
  email = "admin@example.com"
) {
  const form = new FormData()
  form.append(
    "file",
    new File([new Uint8Array(bytes)], "x.csv", { type: "text/csv" })
  )
  const r = await app.request(`/api/admin${path}`, {
    method: "POST",
    headers: { cookie: await cookie(email) },
    body: form,
  })
  const text = await r.text()
  return { status: r.status, text, body: text ? JSON.parse(text) : null }
}
const utf8 = (s: string) => new TextEncoder().encode(s)

/** 한빛이 살 수 있고 재고가 넉넉한 상품 둘 */
async function products() {
  const rows = await sql<
    { id: string; sku: string; moq: number; step: number; stock_qty: number }[]
  >`
    select id, sku, moq, step, stock_qty from products
    where not discontinued and audience = 'all' and stock_qty >= moq * 3 order by id`
  const out = []
  for (const r of rows) {
    if ((await call(H, "GET", `/api/products/${r.id}`)).status === 200)
      out.push(r)
    if (out.length === 2) break
  }
  return out
}
const bizOf = async (id: string) =>
  (await admin(`/accounts/${id}`)).body.bizNo as string

test("공급가 올리기 — 미리 보기(바뀜 · 오류 · 줄 번호) · 오류 있으면 409 UPLOAD_HAS_ERRORS · 깨끗한 파일은 반영(판 번호 +1 · 감사)", async () => {
  const [p1, p2] = await products()
  const biz = await bizOf(H)
  const head = "사업자등록번호,상호,품번,품명,공급가\n"
  const bad = await upload(
    "/excel/prices/preview",
    utf8(
      `${head}${biz},한빛,${p1!.sku},이름,12345\n\n${biz},한빛,${p2!.sku},이름,abc\n000-00-00000,없음,${p1!.sku},이름,1000\n`
    )
  )
  assert.equal(bad.status, 200, bad.text)
  assert.equal(bad.body.counts.change, 1)
  assert.equal(bad.body.counts.error, 2)
  assert.deepEqual(
    (bad.body.rows as { line: number }[]).map((r) => r.line),
    [2, 4, 5],
    "빈 줄을 센 물리 줄 번호"
  )
  const no = await admin(
    "/excel/prices/apply",
    { token: bad.body.token },
    "pa-1"
  )
  assert.equal(no.status, 409)
  assert.equal(no.body.code, "UPLOAD_HAS_ERRORS")
  const [v0] = await sql<
    { v: number }[]
  >`select pricing_version as v from accounts where id = ${H}`
  const ok = await upload(
    "/excel/prices/preview",
    utf8(`${head}${biz},한빛,${p1!.sku},이름,"12,345"\n`)
  )
  assert.equal(ok.body.counts.change, 1, ok.text)
  const r = await admin("/excel/prices/apply", { token: ok.body.token }, "pa-2")
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(r.body, { accounts: 1, changed: 1 })
  const [v1] = await sql<
    { v: number }[]
  >`select pricing_version as v from accounts where id = ${H}`
  assert.equal(v1!.v, v0!.v + 1)
  const [ap] = await sql<
    { pack_price: number }[]
  >`select pack_price from account_prices where account_id = ${H} and product_id = ${p1!.id}`
  assert.equal(ap!.pack_price, 12345)
})

test("엔진 — CP949 파일을 읽음 · 다른 관리자가 반영하면 403 IMPORT_FORBIDDEN · 판 번호가 바뀌면 409 UPLOAD_STALE", async () => {
  const [p1] = await products()
  const biz = await bizOf(H)
  const head = Uint8Array.from(
    Buffer.from(
      "bbe7bef7c0dab5eeb7cfb9f8c8a32cbbf3c8a32cc7b0b9f82cc7b0b8ed2cb0f8b1deb0a10a",
      "hex"
    )
  )
  const body = utf8(`${biz},x,${p1!.sku},x,7777\n`)
  const bytes = new Uint8Array([...head, ...body])
  const pre = await upload("/excel/prices/preview", bytes)
  assert.equal(pre.status, 200, pre.text)
  assert.equal(pre.body.counts.change, 1)
  const other = await operator(
    "/excel/prices/apply",
    { token: pre.body.token },
    "pa-op"
  )
  assert.equal(other.status, 403)
  assert.equal(other.body.code, "IMPORT_FORBIDDEN")
  await sql`update accounts set pricing_version = pricing_version + 1 where id = ${H}`
  const stale = await admin(
    "/excel/prices/apply",
    { token: pre.body.token },
    "pa-3"
  )
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, "UPLOAD_STALE")
})

test("공급가 내려받기 — 거래처의 살 수 있는 상품 전부(없으면 「-」) · 머리 줄이 올리기 양식과 같음", async () => {
  const r = await admin(`/excel/prices?accountId=${H}`)
  assert.equal(r.status, 200, r.text)
  assert.match(r.text, /^사업자등록번호,상호,품번,품명,공급가/)
  assert.match(r.text, /,-\r\n/)
  assert.equal((await admin("/excel/prices?accountId=acc-없음")).status, 404)
})

test("주문 일괄 등록 — 미리 보기(오류: 최소 수량 · 정지 거래처) · 깨끗한 두 묶음은 반영(무통장 · 입금 대기 · admin · 만든 관리자 · 재고 차감 · 감사)", async () => {
  const [p1, p2] = await products()
  const biz = await bizOf(H)
  const head =
    "주문 묶음,사업자등록번호,품번,수량,받는 분,연락처,우편번호,주소,상세,메모\n"
  const ship = "김하나,010-1111-2222,04524,서울시 견본로 1,2층,전화 주문"
  const badQty = Math.max(p1!.moq - 1, 0)
  const bad = await upload(
    "/excel/orders/preview",
    utf8(`${head}A,${biz},${p1!.sku},${badQty || "abc"},${ship}\n`)
  )
  assert.equal(bad.status, 200, bad.text)
  assert.ok(bad.body.counts.error >= 1)
  const file = `${head}A,${biz},${p1!.sku},${p1!.moq},${ship}\nA,${biz},${p2!.sku},${p2!.moq},,,,,,\nB,${biz},${p2!.sku},${p2!.moq},${ship}\n`
  const pre = await upload("/excel/orders/preview", utf8(file))
  assert.equal(pre.status, 200, pre.text)
  assert.equal(pre.body.counts.orders, 2, pre.text)
  assert.equal(pre.body.counts.error, 0)
  const [s0] = await sql<
    { q: number }[]
  >`select stock_qty as q from products where id = ${p2!.id}`
  const r = await admin(
    "/excel/orders/apply",
    { token: pre.body.token },
    "oa-1"
  )
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.created, 2)
  const [o] = await sql<
    {
      price_source: string
      created_by: string | null
      status: string
      pay_method: string
    }[]
  >`
    select price_source, created_by, status, pay_method from orders where id = ${r.body.orders[0].id}`
  assert.deepEqual(
    [o!.price_source, o!.status, o!.pay_method],
    ["admin", "awaiting_payment", "transfer"]
  )
  assert.ok(o!.created_by)
  const [s1] = await sql<
    { q: number }[]
  >`select stock_qty as q from products where id = ${p2!.id}`
  assert.equal(s1!.q, s0!.q - p2!.moq * 2)
  const mine = await call(H, "GET", `/api/orders/${r.body.orders[0].id}`)
  assert.equal(mine.status, 200)
  const [last] = await sql<
    { action: string }[]
  >`select action from audit_log order by n desc limit 1`
  assert.equal(last!.action, "order.import")
})

test("상품 반영도 만든 관리자만(1.10.0) — 다른 관리자 403 IMPORT_FORBIDDEN", async () => {
  const csv = (await admin("/excel/products")).text
  const pre = await admin("/excel/products/preview", { csv })
  assert.equal(pre.status, 200, pre.text)
  const other = await operator(
    "/excel/products/apply",
    { token: pre.body.token },
    "up-op"
  )
  assert.equal(other.status, 403)
  assert.equal(other.body.code, "IMPORT_FORBIDDEN")
})
