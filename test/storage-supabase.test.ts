// Supabase Storage 어댑터(데모 — STORAGE=supabase · src/storage.ts supabaseStore) — 가짜 fetch로 요청 모양 · 실패 · 어드민 올리기 503 경로
// 실제 Supabase에 닿는지는 배포 때 실측(docs/데모-배포.md 「배포 때 실측」)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { readFixture } from "../src/seed.ts"
import {
  CACHE_CONTROL,
  newImageKey,
  objectName,
  setStore,
  supabaseStore,
} from "../src/storage.ts"
import { useShop } from "./shop-helpers.ts"

const { app } = await useShop()
beforeEach(async () => {
  setStore(null)
  const res = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(res.status, 204)
})

const URL_ = "https://abcd.supabase.co"
const SECRET = "sb_secret_" + "s".repeat(30)
const PUBLIC = `${URL_}/storage/v1/object/public/product-images`
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])

type Call = { url: string; init: RequestInit }
function fakeFetch(status: () => number) {
  const calls: Call[] = []
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return new Response(status() < 300 ? "[]" : '{"error":"x"}', {
      status: status(),
    })
  }) as typeof fetch
  return { calls, f }
}
const store = (f: typeof fetch, key = SECRET) =>
  supabaseStore({
    url: URL_,
    key,
    bucket: "product-images",
    publicBase: PUBLIC,
    fetch: f,
  })

test("올리기 — 크기마다 POST /storage/v1/object/<버킷>/p/<키>/<크기>.jpg · 비밀 키는 apikey에만 · 바이트 그대로 · image/jpeg · 1년 캐시 · x-upsert", async () => {
  const { calls, f } = fakeFetch(() => 200)
  const key = newImageKey()
  const small = new Uint8Array([0xff, 0xd8, 0xff, 1])
  const large = new Uint8Array([0xff, 0xd8, 0xff, 2])
  await store(f).put(key, { small, large })
  assert.equal(calls.length, 2)
  for (const [i, [size, bytes]] of (
    [
      ["small", small],
      ["large", large],
    ] as const
  ).entries()) {
    const c = calls[i]!
    assert.equal(
      c.url,
      `${URL_}/storage/v1/object/product-images/${objectName(key, size)}`
    )
    assert.equal(c.init.method, "POST")
    const h = c.init.headers as Record<string, string>
    assert.equal(h.apikey, SECRET)
    assert.equal(
      h.authorization,
      undefined,
      "새 비밀 키는 Bearer에 싣지 않는다"
    )
    assert.equal(h["content-type"], "image/jpeg")
    assert.equal(h["cache-control"], CACHE_CONTROL)
    assert.equal(h["x-upsert"], "true")
    assert.deepEqual(new Uint8Array(c.init.body as Uint8Array), bytes)
  }
})

test("옛 service_role 키(JWT)면 Authorization: Bearer에도 싣는다", async () => {
  const { calls, f } = fakeFetch(() => 200)
  const jwt = "eyJhbGciOiJIUzI1NiJ9.e30.sig"
  await store(f, jwt).put(newImageKey(), { small: JPEG, large: JPEG })
  const h = calls[0]!.init.headers as Record<string, string>
  assert.equal(h.apikey, jwt)
  assert.equal(h.authorization, `Bearer ${jwt}`)
})

test("지우기 — DELETE /storage/v1/object/<버킷> 한 번 · prefixes에 두 크기 경로 · 404도 성공 · 그 밖 실패는 던진다(키 · 응답 본문을 오류 글에 넣지 않음)", async () => {
  let status = 200
  const { calls, f } = fakeFetch(() => status)
  const s = store(f)
  const key = newImageKey()
  await s.remove(key)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, `${URL_}/storage/v1/object/product-images`)
  assert.equal(calls[0]!.init.method, "DELETE")
  assert.deepEqual(JSON.parse(calls[0]!.init.body as string), {
    prefixes: [objectName(key, "small"), objectName(key, "large")],
  })
  status = 404
  await s.remove(key)
  status = 500
  await assert.rejects(
    () => s.remove(key),
    (e: Error) =>
      /지우기 실패 500/.test(e.message) && !e.message.includes(SECRET)
  )
  await assert.rejects(
    () => s.put(key, { small: JPEG, large: JPEG }),
    (e: Error) =>
      /올리기 실패 500/.test(e.message) && !e.message.includes(SECRET)
  )
})

test("공개 주소 — <공개 버킷 주소>/p/<키>/<크기>.jpg", () => {
  const { f } = fakeFetch(() => 200)
  const key = newImageKey()
  assert.equal(
    store(f).url(key, "large"),
    `${PUBLIC}/${objectName(key, "large")}`
  )
})

/** 어드민 사진 올리기 — 검토 모드 시험 로그인 */
async function adminUpload(id: string) {
  const login = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com" }),
  })
  assert.equal(login.status, 204)
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  const form = new FormData()
  form.set("small", new Blob([JPEG]), "s.jpg")
  form.set("large", new Blob([JPEG]), "l.jpg")
  const res = await app.request(`/api/admin/products/${id}/images`, {
    method: "POST",
    headers: { cookie },
    body: form,
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다
  return { status: res.status, body: (await res.json()) as any }
}
const noPhoto = readFixture().products.find(
  (p) => (p.images ?? []).length === 0
)!.id

test("어드민 올리기 — 저장소가 실패하면 503 STORAGE_UNAVAILABLE(사진이 붙지 않음) · 되면 201과 Supabase 공개 주소", async () => {
  const down = fakeFetch(() => 503)
  setStore(store(down.f))
  const fail = await adminUpload(noPhoto)
  assert.equal(fail.status, 503)
  assert.equal(fail.body.code, "STORAGE_UNAVAILABLE")
  const up = fakeFetch(() => 200)
  setStore(store(up.f))
  const ok = await adminUpload(noPhoto)
  assert.equal(ok.status, 201)
  assert.ok(
    (ok.body.images[0].small as string).startsWith(`${PUBLIC}/p/i_`),
    ok.body.images[0].small
  )
  setStore(null)
})
