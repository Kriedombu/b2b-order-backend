// 사업자등록증 올리기(계약 1.6.0 uploadFile) — JPG · PNG만 · 형식은 파일 내용으로 판정(적어 보낸 형식은 믿지 않음) · 저장 형식도 내용으로 · 4MB(1.14.0 — 전에는 10MB) · 빈 파일
import assert from "node:assert/strict"
import { test } from "node:test"

import { sniffImage } from "../src/shop/account.ts"
import { useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9])
const PDF = new TextEncoder().encode(
  "%PDF-1.7\n1 0 obj << /JS (app.alert(1)) >>"
)

const upload = async (
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
  type: string
) => {
  const form = new FormData()
  form.append("file", new File([bytes], name, { type }))
  const res = await app.request("/api/uploads", { method: "POST", body: form })
  const text = await res.text()
  return {
    status: res.status,
    body: JSON.parse(text) as Record<string, unknown>,
  }
}
const storedType = async (id: string) =>
  (
    await sql<
      { content_type: string }[]
    >`select content_type from uploads where id = ${id}`
  )[0]!.content_type

test("JPG · PNG는 201 — 저장 형식은 내용으로 판정한 값", async () => {
  for (const [bytes, name, type, want] of [
    [JPEG, "등록증.jpg", "image/jpeg", "image/jpeg"],
    [PNG, "등록증.png", "image/png", "image/png"],
    // 이름 · 적어 보낸 형식이 틀려도 내용이 PNG면 PNG로 저장
    [PNG, "등록증.jpg", "image/jpeg", "image/png"],
  ] as const) {
    const r = await upload(bytes, name, type)
    assert.equal(r.status, 201, name)
    assert.equal(await storedType(r.body.id as string), want, name)
  }
})

/** 계약 1.14.0 가 — 사업자등록증 상한(4,194,304바이트). 상수가 아니라 계약 값으로 견준다(상한을 되돌리면 빨강) */
const FILE_LIMIT = 4_194_304

test("PDF는 409 FILE_INVALID — 적어 보낸 형식이 image/png여도 내용으로 거절 · 빈 파일 · 4MB 넘음도 409", async () => {
  for (const [bytes, type] of [
    [PDF, "application/pdf"],
    [PDF, "image/png"],
    [new TextEncoder().encode("<svg onload=alert(1)>"), "image/jpeg"],
    [new Uint8Array(0), "image/png"],
  ] as const) {
    const r = await upload(bytes, "등록증", type)
    assert.equal(r.status, 409, type)
    assert.equal(r.body.code, "FILE_INVALID")
  }
  const big = new Uint8Array(FILE_LIMIT + 1)
  big.set(PNG)
  const over = await upload(big, "큰.png", "image/png")
  assert.equal(over.status, 409)
  assert.equal(over.body.code, "FILE_INVALID")
})

test("4MB 경계 — 꼭 4,194,304바이트는 201(1.14.0 가)", async () => {
  const edge = new Uint8Array(FILE_LIMIT)
  edge.set(PNG)
  const r = await upload(edge, "경계.png", "image/png")
  assert.equal(r.status, 201)
  const [row] = await sql<
    { size: number }[]
  >`select size from uploads where id = ${r.body.id as string}`
  assert.equal(row!.size, FILE_LIMIT)
})

test("내용 판정 — JPEG FF D8 FF · PNG 8바이트 서명만", () => {
  assert.equal(sniffImage(JPEG), "image/jpeg")
  assert.equal(sniffImage(PNG), "image/png")
  assert.equal(sniffImage(PDF), null)
  assert.equal(sniffImage(PNG.slice(0, 7)), null)
  assert.equal(sniffImage(new Uint8Array([0xff, 0xd8])), null)
})

/** 검증 숫자가 맞는 사업자등록번호(앞 9자리 → 10자리) */
function bizNo(front9: string): string {
  const w = [1, 3, 7, 1, 3, 7, 1, 3, 5]
  const d = [...front9].map(Number)
  let sum = d.reduce((s, x, i) => s + x * w[i]!, 0)
  sum += Math.floor((d[8]! * 5) / 10)
  return front9 + String((10 - (sum % 10)) % 10)
}
async function signupWith(fileId: string, n: number) {
  const settings = (await (await app.request("/api/settings")).json()) as {
    documents: { doc: string; version: string }[]
  }
  return app.request("/api/signup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: `w8-upload-${n}@example.com`,
      password: "test12345",
      company: {
        name: `업로드 시험 ${n}`,
        bizNo: bizNo(`81${String(n).padStart(7, "0")}`),
        ceo: "대표",
        address: "서울시 견본로 1",
        phone: "02-000-0000",
        zip: "04524",
      },
      manager: {
        name: "담당",
        phone: "010-0000-0000",
        email: `m${n}@example.com`,
      },
      bizCertFileId: fileId,
      agreements: settings.documents.map((d) => ({
        doc: d.doc,
        version: d.version,
      })),
    }),
  })
}

test("D19 업로드 id는 차례 번호가 아니다(남의 파일 id를 짐작하지 못하게)", async () => {
  const a = (await upload(JPEG, "a.jpg", "image/jpeg")).body.id as string
  const b = (await upload(JPEG, "b.jpg", "image/jpeg")).body.id as string
  assert.doesNotMatch(a, /^up-\d+$/)
  assert.notEqual(a, b)
})

test("R20 같은 파일 id로 두 번째 가입은 409 FILE_INVALID — 파일은 한 계정만", async () => {
  await sql`delete from accounts where email like 'w8-upload-%'`
  const id = (await upload(JPEG, "c.jpg", "image/jpeg")).body.id as string
  const first = await signupWith(id, 1)
  assert.equal(first.status, 201, await first.text())
  const second = await signupWith(id, 2)
  const text = await second.text()
  assert.equal(second.status, 409, text)
  assert.equal((JSON.parse(text) as { code: string }).code, "FILE_INVALID")
  await sql`delete from sessions where account_id in (select id from accounts where email like 'w8-upload-%')`
  await sql`delete from accounts where email like 'w8-upload-%'`
})
