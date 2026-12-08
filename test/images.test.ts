// 상품 이미지 — 저장소 어댑터 · 올리기(선행 큐 줄 · 바꾸기) · 고치기(base · 순서 · 빼기) · 대표(1.5.0 — 순서와 따로) · 정리 작업 · 시드 견본(docs/이미지-설계안.md §2 · §5)
// HTTP 연산은 계약 1.4.0을 받은 뒤 admin 시험에서 — 여기는 서비스와 DB 규칙
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { beforeEach, test } from "node:test"

import {
  arrangeImages,
  DELETE_GRACE_MS,
  IMAGE_MAX,
  imageKeysOf,
  sweepImages,
  uploadImage,
} from "../src/images.ts"
import { readFixture, seed } from "../src/seed.ts"
import {
  fsStore,
  gcsStore,
  IMAGE_KEY_RE,
  memoryStore,
  newImageKey,
  objectName,
} from "../src/storage.ts"
import { useTestDb } from "./helpers.ts"

const { sql } = await useTestDb()
let store = memoryStore()
beforeEach(async () => {
  store = memoryStore()
  await seed(sql, Date.now(), store)
})

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const files = { small: JPEG, large: JPEG }
const fixture = readFixture()
const withImages = (n: number) =>
  fixture.products.find((p) => (p.images ?? []).length === n)!.id
const keysOf = async (id: string) =>
  (await imageKeysOf(sql, [id])).get(id)!.keys
const coverOf = async (id: string) =>
  (await imageKeysOf(sql, [id])).get(id)!.cover
/** 고치기 — 화면처럼 지금 목록 · 대표를 base · baseCover로 */
const arrangeNow = async (
  id: string,
  keys: string[],
  cover: string | null = keys[0] ?? null
) =>
  arrangeImages(sql, store, {
    productId: id,
    base: await keysOf(id),
    baseCover: await coverOf(id),
    keys,
    cover,
  })
/** 삭제 큐(키 순) — 평범한 배열로(postgres.js 결과는 deepEqual에서 배열과 다르다) */
const queue = async () => [
  ...(await sql<
    { key: string; due_at: Date; reason: string }[]
  >`select key, due_at, reason from image_delete_queue order by key`),
]

test("새 키 — i_ + base32 26자 · 겹치지 않음", () => {
  const keys = new Set(Array.from({ length: 200 }, newImageKey))
  assert.equal(keys.size, 200)
  for (const k of keys) assert.match(k, IMAGE_KEY_RE)
})

test("fs 저장소 — 쓰고 읽고 지운다 · 없는 키 지우기는 성공 · 주소는 공개 접두사 + p/<키>/<크기>.jpg", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "img-fs-"))
  const fs = fsStore(dir, "http://h/media")
  const key = newImageKey()
  await fs.put(key, files)
  assert.deepEqual(new Uint8Array((await fs.read(key, "large"))!), JPEG)
  assert.equal(fs.url(key, "small"), `http://h/media/p/${key}/small.jpg`)
  await fs.remove(key)
  assert.equal(await fs.read(key, "small"), null)
  await fs.remove(key)
})

test("gcs 저장소 — 요청 모양(multipart · 이름 · 캐시 · 형식 · 토큰) · 지우기 404는 성공 · 500은 던진다 — 실제 GCS는 부르지 않는다", async () => {
  const calls: { url: string; init: RequestInit }[] = []
  let status = 200
  const fake = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response("{}", { status })
  }) as typeof fetch
  const gcs = gcsStore({
    bucket: "b-img",
    publicBase: "https://storage.googleapis.com/b-img",
    fetch: fake,
    token: async () => "tok",
  })
  const key = newImageKey()
  await gcs.put(key, files)
  assert.equal(calls.length, 2)
  for (const [i, size] of (["small", "large"] as const).entries()) {
    const c = calls[i]!
    assert.equal(
      c.url,
      "https://storage.googleapis.com/upload/storage/v1/b/b-img/o?uploadType=multipart"
    )
    const h = c.init.headers as Record<string, string>
    assert.equal(h.authorization, "Bearer tok")
    assert.match(h["content-type"]!, /^multipart\/related; boundary=/)
    const body = Buffer.from(c.init.body as Uint8Array).toString("latin1")
    assert.ok(body.includes(`"name":"${objectName(key, size)}"`))
    assert.ok(
      body.includes('"cacheControl":"public, max-age=31536000, immutable"')
    )
    assert.ok(body.includes('"contentType":"image/jpeg"'))
  }
  calls.length = 0
  status = 404
  await gcs.remove(key)
  assert.equal(calls.length, 2)
  assert.equal(calls[0]!.init.method, "DELETE")
  assert.equal(
    calls[0]!.url,
    `https://storage.googleapis.com/storage/v1/b/b-img/o/${encodeURIComponent(`p/${key}/small.jpg`)}`
  )
  status = 500
  await assert.rejects(gcs.remove(key), /GCS 지우기 실패 500/)
  assert.equal(
    gcs.url(key, "large"),
    `https://storage.googleapis.com/b-img/p/${key}/large.jpg`
  )
})

test("시드 — 목 데이터의 사진 줄(자리 순) · 대표(목 데이터 cover — 첫째가 아닌 상품 포함) · 견본 파일은 있는 키만 올림(파일 없는 키는 줄만 — 불러오기 실패 상태)", async () => {
  const all = fixture.products.flatMap((p) => p.images ?? [])
  const [n] = await sql<
    { n: number }[]
  >`select count(*)::int as n from product_images`
  assert.equal(n!.n, all.length)
  for (const p of fixture.products.filter((x) => x.images?.length)) {
    assert.deepEqual(await keysOf(p.id), p.images)
    assert.equal(await coverOf(p.id), p.cover)
  }
  assert.ok(
    fixture.products.some((p) => p.cover && p.cover !== p.images?.[0]),
    "대표가 첫째가 아닌 견본 상품"
  )
  // 파일이 없는 키(사용자 웹 목 ml-0310 첫 사진)는 올리지 않는다
  const missing = all.filter((k) => !store.files.has(objectName(k, "small")))
  assert.equal(store.files.size, (all.length - missing.length) * 2)
  assert.ok(missing.length >= 1)
})

test("올리기 — 끝 자리에 붙고 선행 큐 줄은 지워진다 · 0장 상품이면 대표 · 끝에 붙은 사진은 대표가 되지 않는다", async () => {
  const id = withImages(0)
  const r = await uploadImage(sql, store, { productId: id, files, by: "ad-1" })
  assert.ok(r.ok)
  assert.deepEqual(await keysOf(id), [r.key])
  assert.equal(r.images[0]!.small, store.url(r.key, "small"))
  assert.equal(r.cover, r.key)
  assert.deepEqual(await queue(), [])
  const r2 = await uploadImage(sql, store, { productId: id, files, by: "ad-1" })
  assert.ok(r2.ok)
  assert.deepEqual(await keysOf(id), [r.key, r2.key])
  assert.equal(r2.cover, r.key)
  assert.equal(await coverOf(id), r.key)
})

test("올리기 — 5장이면 IMAGE_LIMIT(쓰기 전에 · 큐 줄 없음) · 없는 상품 NOT_FOUND", async () => {
  const id = withImages(IMAGE_MAX)
  const r = await uploadImage(sql, store, { productId: id, files, by: "ad-1" })
  assert.deepEqual(r, { ok: false, error: "IMAGE_LIMIT" })
  assert.deepEqual(await queue(), [])
  assert.deepEqual(
    await uploadImage(sql, store, { productId: "no-such", files, by: "x" }),
    { ok: false, error: "NOT_FOUND" }
  )
})

test("바꾸기(replace · G8) — 5장이어도 그 자리에 · 장수 그대로 · 옛 키는 큐(유예 8일) · 대표를 바꾸면 새 사진이 대표 · 붙어 있지 않은 키면 IMAGES_CHANGED", async () => {
  const id = withImages(IMAGE_MAX)
  const before = await keysOf(id)
  const old = before[2]!
  assert.equal(await coverOf(id), old, "견본 tp-0301 — 대표는 셋째")
  const t = Date.now()
  const r = await uploadImage(sql, store, {
    productId: id,
    files,
    replace: old,
    by: "ad-1",
  })
  assert.ok(r.ok)
  const after = await keysOf(id)
  assert.equal(after.length, IMAGE_MAX)
  assert.equal(after[2], r.key)
  assert.equal(r.cover, r.key)
  assert.equal(await coverOf(id), r.key)
  assert.deepEqual(
    after.filter((_, i) => i !== 2),
    before.filter((_, i) => i !== 2)
  )
  const q = await queue()
  assert.equal(q.length, 1)
  assert.equal(q[0]!.key, old)
  assert.equal(q[0]!.reason, "detached")
  assert.ok(q[0]!.due_at.getTime() >= t + DELETE_GRACE_MS - 5_000)
  assert.deepEqual(
    await uploadImage(sql, store, {
      productId: id,
      files,
      replace: old,
      by: "ad-1",
    }),
    { ok: false, error: "IMAGES_CHANGED" }
  )
  // 대표가 아닌 사진을 바꾸면 대표 그대로
  const r2 = await uploadImage(sql, store, {
    productId: id,
    files,
    replace: after[0]!,
    by: "ad-1",
  })
  assert.ok(r2.ok)
  assert.equal(r2.cover, r.key)
})

test("올리기 — 저장소 쓰기 실패면 STORAGE_UNAVAILABLE · 붙지 않음 · 큐 줄은 「지금 지움」(failed) · 바꾸기면 옛 사진 그대로", async () => {
  const id = withImages(IMAGE_MAX)
  const before = await keysOf(id)
  store.fail.put = true
  const r = await uploadImage(sql, store, {
    productId: id,
    files,
    replace: before[0]!,
    by: "ad-1",
  })
  assert.deepEqual(r, { ok: false, error: "STORAGE_UNAVAILABLE" })
  assert.deepEqual(await keysOf(id), before)
  const q = await queue()
  assert.equal(q.length, 1)
  assert.equal(q[0]!.reason, "failed")
  assert.ok(q[0]!.due_at.getTime() <= Date.now())
})

test("동시 올리기 — 4장인 상품에 둘을 한꺼번에 × 5번 — 붙는 것은 언제나 하나(나머지 IMAGE_LIMIT · 큐에 남아 지워짐)", async () => {
  const id = withImages(0)
  for (let round = 0; round < 5; round++) {
    await seed(sql, Date.now(), store)
    for (let i = 0; i < IMAGE_MAX - 1; i++)
      assert.ok(
        (await uploadImage(sql, store, { productId: id, files, by: "a" })).ok
      )
    const rs = await Promise.all([
      uploadImage(sql, store, { productId: id, files, by: "a" }),
      uploadImage(sql, store, { productId: id, files, by: "b" }),
    ])
    assert.equal(rs.filter((r) => r.ok).length, 1, `round ${round}`)
    assert.equal((await keysOf(id)).length, IMAGE_MAX)
    // 진 쪽이 쓰기 전 검사에서 막혔으면 큐 줄 없음 · 쓴 뒤 붙일 때 막혔으면 선행 큐 줄 하나(정리 작업이 지움)
    const q = await queue()
    assert.ok(q.length <= 1 && q.every((x) => x.reason === "upload"))
  }
})

test("고치기 — 순서(가운데 → 첫째) · 대표 · 빼기는 같은 트랜잭션에서 큐로 · 파일은 그대로(유예)", async () => {
  const id = withImages(IMAGE_MAX)
  const base = await keysOf(id)
  const keys = [base[2]!, base[0]!, base[1]!, base[4]!]
  const r = await arrangeNow(id, keys, base[2]!)
  assert.ok(r.ok)
  assert.deepEqual(await keysOf(id), keys)
  assert.equal(r.cover, base[2])
  assert.deepEqual(r.removed, [base[3]])
  assert.equal(r.reordered, true)
  assert.deepEqual(
    (await queue()).map((q) => [q.key, q.reason]),
    [[base[3], "detached"]]
  )
  assert.ok(store.files.has(objectName(base[3]!, "small")))
})

test("고치기 — base · baseCover가 지금과 다르면 IMAGES_CHANGED(대표만 달라도) · 겹친 키 · base 밖 키 · 대표 규칙은 INVALID · 없는 상품 NOT_FOUND", async () => {
  const id = withImages(IMAGE_MAX)
  const base = await keysOf(id)
  const baseCover = await coverOf(id)
  const stale = [...base].reverse()
  const go = (
    b: string[],
    bc: string | null,
    keys: string[],
    cover: string | null
  ) =>
    arrangeImages(sql, store, {
      productId: id,
      base: b,
      baseCover: bc,
      keys,
      cover,
    })
  const changed = { ok: false, error: "IMAGES_CHANGED" }
  const invalid = { ok: false, error: "INVALID" }
  assert.deepEqual(await go(stale, baseCover, stale, baseCover), changed)
  assert.deepEqual(await go(base, base[0]!, base, base[0]!), changed)
  for (const keys of [[base[0]!, base[0]!], [newImageKey()]])
    assert.deepEqual(await go(base, baseCover, keys, keys[0]!), invalid)
  // 대표 규칙 — keys 밖 · keys가 있는데 null · keys가 비었는데 값
  assert.deepEqual(await go(base, baseCover, base.slice(1), base[0]!), invalid)
  assert.deepEqual(await go(base, baseCover, base, null), invalid)
  assert.deepEqual(await go(base, baseCover, [], base[0]!), invalid)
  assert.deepEqual(await keysOf(id), base)
  assert.deepEqual(
    await arrangeImages(sql, store, {
      productId: "no",
      base: [],
      baseCover: null,
      keys: [],
      cover: null,
    }),
    { ok: false, error: "NOT_FOUND" }
  )
})

test("대표는 순서와 따로 — 대표만 바꾸면 순서 그대로 · 순서를 바꿔도 대표 그대로 · 대표를 빼면 화면이 보낸 대표 · 모두 빼면 null", async () => {
  const id = withImages(IMAGE_MAX)
  const base = await keysOf(id)
  let r = await arrangeNow(id, base, base[3]!)
  assert.ok(r.ok)
  assert.deepEqual(await keysOf(id), base)
  assert.equal(await coverOf(id), base[3])
  assert.equal(r.reordered, false)
  const swapped = [base[1]!, base[0]!, ...base.slice(2)]
  r = await arrangeNow(id, swapped, base[3]!)
  assert.ok(r.ok)
  assert.equal(await coverOf(id), base[3])
  const rest = swapped.filter((k) => k !== base[3])
  r = await arrangeNow(id, rest, rest[0]!)
  assert.ok(r.ok)
  assert.equal(await coverOf(id), rest[0])
  r = await arrangeNow(id, [], null)
  assert.ok(r.ok)
  assert.equal(await coverOf(id), null)
})

test("대표는 상품마다 하나 — DB 색인이 막는다(앱 검사를 거치지 않은 쓰기도)", async () => {
  const id = withImages(IMAGE_MAX)
  await assert.rejects(
    sql`update product_images set cover = true where product_id = ${id}`,
    /product_images_one_cover/
  )
})

test("동시 고치기 — 같은 base로 다른 순서 다섯을 한꺼번에 × 5번 — 성공은 언제나 하나(나머지 IMAGES_CHANGED)", async () => {
  const id = withImages(IMAGE_MAX)
  for (let round = 0; round < 5; round++) {
    await seed(sql, Date.now(), store)
    const base = await keysOf(id)
    const baseCover = await coverOf(id)
    const orders = base.map((_, i) => [
      base[i]!,
      ...base.filter((_, j) => j !== i),
    ])
    const rs = await Promise.all(
      orders.slice(1).map((keys) =>
        arrangeImages(sql, store, {
          productId: id,
          base,
          baseCover,
          keys,
          cover: baseCover,
        })
      )
    )
    assert.equal(rs.filter((r) => r.ok).length, 1, `round ${round}`)
    assert.ok(
      rs.every((r) => r.ok || r.error === "IMAGES_CHANGED"),
      `round ${round}`
    )
  }
})

test("동시 대표 바꾸기 — 같은 base · baseCover로 다른 대표 넷을 한꺼번에 × 5번 — 성공은 언제나 하나 · 대표는 하나", async () => {
  const id = withImages(IMAGE_MAX)
  for (let round = 0; round < 5; round++) {
    await seed(sql, Date.now(), store)
    const base = await keysOf(id)
    const baseCover = await coverOf(id)
    const rs = await Promise.all(
      base
        .filter((k) => k !== baseCover)
        .map((cover) =>
          arrangeImages(sql, store, {
            productId: id,
            base,
            baseCover,
            keys: base,
            cover,
          })
        )
    )
    assert.equal(rs.filter((r) => r.ok).length, 1, `round ${round}`)
    const [n] = await sql<{ n: number }[]>`
      select count(*)::int as n from product_images where product_id = ${id} and cover`
    assert.equal(n!.n, 1, `round ${round}`)
  }
})

test("정리 작업 — 기한 지난 줄만 파일 · 줄을 지운다 · 기한 전 줄은 그대로 · 파일 지우기 실패면 줄이 남는다(다음 차례)", async () => {
  const id = withImages(IMAGE_MAX)
  const base = await keysOf(id)
  await arrangeNow(id, base.slice(0, 3))
  const [gone, later] = [base[3]!, base[4]!]
  await sql`update image_delete_queue set due_at = ${new Date(Date.now() - 1000)} where key = ${gone}`
  store.fail.remove = true
  assert.deepEqual(await sweepImages(sql, store), { deleted: 0, failed: 1 })
  assert.equal((await queue()).length, 2)
  store.fail.remove = false
  assert.deepEqual(await sweepImages(sql, store), { deleted: 1, failed: 0 })
  assert.ok(!store.files.has(objectName(gone, "small")))
  assert.ok(store.files.has(objectName(later, "large")))
  assert.deepEqual(
    (await queue()).map((q) => q.key),
    [later]
  )
})

test("정리 작업 — 둘이 한꺼번에 돌아도 한 번(권고 잠금)", async () => {
  const id = withImages(IMAGE_MAX)
  await arrangeNow(id, [], null)
  await sql`update image_delete_queue set due_at = ${new Date(0)}`
  const rs = await Promise.all([
    sweepImages(sql, store),
    sweepImages(sql, store),
  ])
  assert.equal(
    rs.reduce((n, r) => n + r.deleted, 0),
    IMAGE_MAX
  )
  assert.deepEqual(await queue(), [])
})
