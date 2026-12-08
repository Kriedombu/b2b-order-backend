// 6차 고침 12 — 공급가 CSV 상한
// ① 거래처마다 200줄 상한 없음 — 받은 양식(그 거래처가 살 수 있는 상품 전부)을 그대로 올려도 오류 없음(전: 202행 오류)
// ② 상한은 「바뀌는 줄 1,000」 — 바뀌지 않는 줄은 세지 않음 ③ 파일 4MB(데모 Vercel 요청 본문 4.5MB 고정 — 공식 문서) · 넘으면 「바꾼 줄만」 안내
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
async function upload(text: string) {
  const form = new FormData()
  form.append(
    "file",
    new File([new TextEncoder().encode(text)], "x.csv", { type: "text/csv" })
  )
  const r = await app.request("/api/admin/excel/prices/preview", {
    method: "POST",
    headers: { cookie: await cookie() },
    body: form,
  })
  const t = await r.text()
  return { status: r.status, text: t, body: t ? JSON.parse(t) : null }
}
/** 모든 거래처가 살 수 있는 상품 n개를 더한다(품번 ZZ-0000부터) */
async function addProducts(n: number) {
  const [p] =
    await sql`select * from products where audience = 'all' order by id limit 1`
  const rows = Array.from({ length: n }, (_, i) => ({
    ...p,
    id: `zz-${i}`,
    sku: `ZZ-${String(i).padStart(4, "0")}`,
  }))
  for (let i = 0; i < n; i += 500)
    await sql`insert into products ${sql(rows.slice(i, i + 500))}`
}
const HEAD = "사업자등록번호,상호,품번,품명,공급가\r\n"

test("받은 양식 그대로(상품 200개 넘음) — 오류 없음 · 바뀜 0", async () => {
  await addProducts(230)
  const r = await app.request(`/api/admin/excel/prices?accountId=${H}`, {
    headers: { cookie: await cookie() },
  })
  const csv = await r.text()
  assert.ok(csv.trim().split(/\r?\n/).length > 230)
  const pre = await upload(csv)
  assert.equal(pre.status, 200, pre.text)
  assert.equal(pre.body.counts.error, 0, pre.text.slice(0, 400))
  assert.equal(pre.body.counts.change, 0)
})

test("바뀌는 줄 1,000까지 — 1,000은 통과 · 1,001은 파일 오류(바뀌지 않는 줄은 세지 않음)", async () => {
  await addProducts(1001)
  const biz = (await admin(`/accounts/${H}`)).body.bizNo as string
  const lines = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => `${biz},,ZZ-${String(i).padStart(4, "0")},,${10000 + i}`
    ).join("\r\n")
  const ok = await upload(HEAD + lines(1000))
  assert.equal(ok.status, 200, ok.text.slice(0, 300))
  assert.equal(ok.body.counts.change, 1000)
  const over = await upload(HEAD + lines(1001))
  assert.equal(over.status, 422, over.text.slice(0, 300))
  assert.match(over.text, /1,000줄/)
})

test("파일 4MB 넘음 — 422 · 「바꾼 줄만」 안내", async () => {
  const filler = `${"0".repeat(10)},,ZZ-0000,,-\r\n`
  const big =
    HEAD + filler.repeat(Math.ceil((4 * 1_048_576) / filler.length) + 10)
  const r = await upload(big)
  assert.equal(r.status, 422, r.text.slice(0, 300))
  assert.match(r.text, /바꾼 줄만/)
})
