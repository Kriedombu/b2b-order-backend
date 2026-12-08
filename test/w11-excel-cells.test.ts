// 6차 고침 13 — 엑셀을 거친 주문 일괄 파일
// 엑셀은 우편번호 06236을 숫자로 읽어 6236으로 저장한다(실측) · 양식이 ="06236"(글 칸)으로 쓰면 그 꼴 그대로 올라올 수 있다
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

async function cookie() {
  const r = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com" }),
  })
  return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}
async function preview(text: string) {
  const form = new FormData()
  form.append(
    "file",
    new File([new TextEncoder().encode(text)], "x.csv", { type: "text/csv" })
  )
  const r = await app.request("/api/admin/excel/orders/preview", {
    method: "POST",
    headers: { cookie: await cookie() },
    body: form,
  })
  const t = await r.text()
  return { status: r.status, text: t, body: t ? JSON.parse(t) : null }
}
const HEAD =
  "주문 묶음,사업자등록번호,품번,수량,받는 분,연락처,우편번호,주소,상세,메모\r\n"

async function okProduct() {
  const [p] = await sql<{ sku: string; moq: number }[]>`
    select sku, moq from products where not discontinued and audience = 'all' and stock_qty >= moq * 3 order by id limit 1`
  return p!
}

test("네 자리 우편번호(엑셀이 앞 0을 뗌) — 앞에 0을 채워 받음", async () => {
  const p = await okProduct()
  const biz = (await admin(`/accounts/${H}`)).body.bizNo as string
  const r = await preview(
    `${HEAD}1,${biz},${p.sku},${p.moq},홍길동,010-0000-0000,6236,서울특별시 강남구 견본로 1,2층,\r\n`
  )
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.counts.error, 0, r.text)
  assert.equal(r.body.counts.orders, 1)
})

test('="…" 글 칸(양식 그대로) — 감쌈을 벗겨 받음(사업자번호 · 연락처 · 우편번호)', async () => {
  const p = await okProduct()
  const biz = (await admin(`/accounts/${H}`)).body.bizNo as string
  const r = await preview(
    `${HEAD}1,"=""${biz.replaceAll("-", "")}""",${p.sku},${p.moq},홍길동,"=""01000000000""","=""06236""",서울특별시 강남구 견본로 1,2층,\r\n`
  )
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.counts.error, 0, r.text)
  assert.equal(r.body.counts.orders, 1)
})
