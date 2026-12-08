// 계약 1.11.0 아 — 사업자등록증 교체(PUT /admin/accounts/{id}/biz-cert · 최고 관리자만)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3])
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9])

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

async function cookie(email = "admin@example.com") {
  const r = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  })
  return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}
async function replace(
  c: string,
  bytes: Uint8Array<ArrayBuffer> | null,
  reason: string,
  id = H,
  key = `bc-${Math.random()}`
) {
  const form = new FormData()
  if (bytes) form.append("file", new File([bytes], "새-등록증.png"))
  form.append("reason", reason)
  const r = await app.request(`/api/admin/accounts/${id}/biz-cert`, {
    method: "PUT",
    headers: { cookie: c, "idempotency-key": key },
    body: form,
  })
  const t = await r.text()
  return { status: r.status, text: t, body: t ? JSON.parse(t) : null }
}

test("최고 관리자 — 바꾸면 상세 등록증 이름 · 내려받기 바이트가 새 파일 · 감사에 옛 → 새 · 옛 파일 줄은 남음", async () => {
  const c = await cookie()
  const before = await replace(c, PNG, "재발급본을 메일로 받음")
  assert.equal(before.status, 200, before.text)
  const [first] = await sql<{ biz_cert_file_id: string }[]>`
    select biz_cert_file_id from accounts where id = ${H}`
  const r = await replace(c, JPG, "다시 받은 등록증")
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.bizCert.name, "새-등록증.png")
  const file = await app.request(`/api/admin/accounts/${H}/biz-cert`, {
    headers: { cookie: c },
  })
  assert.equal(file.status, 200)
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), JPG)
  const [old] =
    await sql`select 1 from uploads where id = ${first!.biz_cert_file_id}`
  assert.ok(old, "옛 파일 줄이 지워졌다")
  const audit = await app.request(
    "/api/admin/audit?action=account.biz_cert_replace&size=1",
    { headers: { cookie: c } }
  )
  const row = ((await audit.json()) as { items: { summary: string }[] })
    .items[0]!
  assert.match(row.summary, new RegExp(first!.biz_cert_file_id))
  assert.match(row.summary, /다시 받은 등록증/)
})

test("운영자 403 · 칸 오류 422 file(형식 · 없음) · reason · 없는 거래처 404", async () => {
  const op = await replace(await cookie("operator@example.com"), PNG, "사유 둘")
  assert.equal(op.status, 403, op.text)
  const c = await cookie()
  const pdf = await replace(c, new TextEncoder().encode("%PDF-1.7"), "사유 둘")
  assert.equal(pdf.status, 422)
  assert.equal(pdf.body.errors[0].field, "file")
  const none = await replace(c, null, "사유 둘")
  assert.equal(none.body.errors[0].field, "file")
  const short = await replace(c, PNG, "가")
  assert.equal(short.status, 422)
  assert.equal(short.body.errors[0].field, "reason")
  assert.equal((await replace(c, PNG, "사유 둘", "acc-none")).status, 404)
})

test("4MB 넘는 파일 — 422 file(읽지 않음)", async () => {
  const big = new Uint8Array(4 * 1_048_576 + 100 * 1024)
  big.set(PNG)
  const r = await replace(await cookie(), big, "큰 파일")
  assert.equal(r.status, 422, r.text.slice(0, 200))
  assert.equal(r.body.errors[0].field, "file")
})

test("파일 하나 = 한 계정(DB 부분 고유 색인)", async () => {
  await replace(await cookie(), PNG, "재발급본")
  const [a] = await sql<{ biz_cert_file_id: string }[]>`
    select biz_cert_file_id from accounts where id = ${H}`
  await assert.rejects(
    sql`update accounts set biz_cert_file_id = ${a!.biz_cert_file_id} where id = 'acc-dawon'`,
    /accounts_one_biz_cert/
  )
})
