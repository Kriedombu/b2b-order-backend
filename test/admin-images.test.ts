// 어드민 상품 사진 연산(계약 1.4.0 · 대표 1.5.0 — adminUploadProductImage · adminArrangeProductImages · adminTestRunImageSweep) — HTTP 판정 · 감사 · 사용자 웹에 바로 보임 · 엑셀 지문 · 시험 시계 정리
// 규칙 자체(선행 큐 줄 · 동시 명령)는 test/images.test.ts — 여기는 본문 · 판정 순서 · 응답 모양 · 연결
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { IMAGE_FILE_MAX, IMAGE_MAX } from "../src/images.ts"
import { readFixture } from "../src/seed.ts"
import { useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
beforeEach(async () => {
  const res = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(res.status, 204)
})

const fixture = readFixture()
const withImages = (n: number) =>
  fixture.products.find((p) => (p.images ?? []).length === n)!.id
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70])
/** 계약 1.14.0 나 — 사진 한 파일 상한(2,097,152바이트). 상수가 아니라 계약 값으로 견준다(상한을 되돌리면 빨강) */
const PHOTO_LIMIT = 2_097_152
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function login(email = "admin@example.com"): Promise<string> {
  const res = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  })
  assert.equal(res.status, 204)
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}

const done = async (res: Response) => {
  const text = await res.text()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다(모양은 어드민 판정 표가 잰다)
  return { status: res.status, body: (text ? parse(text) : null) as any }
}

/** 올리기 — files를 생략하면 small · large 모두 JPEG */
async function upload(
  cookie: string | null,
  id: string,
  opts: {
    small?: Uint8Array<ArrayBuffer>
    large?: Uint8Array<ArrayBuffer>
    replace?: string
    omit?: "small"
    state?: string
  } = {}
) {
  const form = new FormData()
  if (opts.omit !== "small")
    form.set("small", new Blob([opts.small ?? JPEG]), "s.jpg")
  form.set("large", new Blob([opts.large ?? JPEG]), "l.jpg")
  if (opts.replace) form.set("replace", opts.replace)
  return done(
    await app.request(`/api/admin/products/${id}/images`, {
      method: "POST",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(opts.state ? { "x-review-state": opts.state } : {}),
      },
      body: form,
    })
  )
}

async function arrange(
  cookie: string,
  id: string,
  body: unknown,
  state?: string
) {
  return done(
    await app.request(`/api/admin/products/${id}/images`, {
      method: "PATCH",
      headers: {
        cookie,
        "content-type": "application/json",
        ...(state ? { "x-review-state": state } : {}),
      },
      body: JSON.stringify(body),
    })
  )
}

/** 어드민 상세의 사진 키(자리 순) · 대표 */
const photosOf = async (cookie: string, id: string) => {
  const { body } = await done(
    await app.request(`/api/admin/products/${id}`, { headers: { cookie } })
  )
  return {
    keys: (body.images as { key: string }[]).map((x) => x.key),
    cover: body.cover as string | null,
  }
}
const keysOf = async (cookie: string, id: string) =>
  (await photosOf(cookie, id)).keys

const lastAudit = async () =>
  (
    await sql<
      { action: string; summary: string; target_id: string }[]
    >`select action, summary, target_id from audit_log order by n desc limit 1`
  )[0]!

test("올리기 — 201 · 끝 자리 · 응답 = 바뀐 뒤 목록 · 감사 「사진 추가」 · 사용자 웹 요약 image · 상세 images에 바로 · 주소로 받으면 그 바이트", async () => {
  const me = await login()
  // 사진 0장 · 손님 목록에 보이는 상품(사용자 웹 검토 패키지 「0장」)
  const id = "bd-0705"
  const r = await upload(me, id)
  assert.equal(r.status, 201)
  assert.equal(r.body.images.length, 1)
  const img = r.body.images[0]
  assert.equal(r.body.cover, img.key)
  assert.match(img.key, /^i_[a-z2-7]{26}$/)
  assert.match(img.small, /^http:\/\/.+\/media\/p\/i_[a-z2-7]{26}\/small\.jpg$/)
  assert.deepEqual(await lastAudit(), {
    action: "product.update",
    summary: "사진 추가 — 1번째(모두 1장)",
    target_id: id,
  })
  const detail = await call(null, "GET", `/api/products/${id}`)
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body.images, [img])
  const list = await call(null, "GET", `/api/products?size=48`)
  const card = (list.body.items as { id: string; image: unknown }[]).find(
    (x) => x.id === id
  )
  assert.deepEqual(card?.image, img)
  // 로컬 저장소(fs) — /media가 같은 바이트를 내준다
  const media = await app.request(new URL(img.small).pathname)
  assert.equal(media.status, 200)
  assert.deepEqual(new Uint8Array(await media.arrayBuffer()), JPEG)
})

test("올리기 거절 — 401 손님 · 404 없는 상품 · 400 칸 없음 · 409 IMAGE_INVALID(형식 · 한 파일 2MB 초과 · 본문 상한) · 409 IMAGE_LIMIT(6번째) · 503 photo_fail(쓰지 않음)", async () => {
  const me = await login()
  assert.equal((await upload(null, withImages(0))).status, 401)
  assert.equal((await upload(me, "no-such")).status, 404)
  const missing = await upload(me, withImages(0), { omit: "small" })
  assert.equal(missing.status, 400)
  const png = await upload(me, withImages(0), { small: PNG })
  assert.equal(png.status, 409)
  assert.equal(png.body.code, "IMAGE_INVALID")
  assert.equal(png.body.title, "사진 형식이 아닙니다")
  // large만 JPEG가 아니어도(이미지 새 검토 IR-04)
  const pngLarge = await upload(me, withImages(0), { large: PNG })
  assert.equal(pngLarge.status, 409)
  assert.equal(pngLarge.body.title, "사진 형식이 아닙니다")
  const big = new Uint8Array(PHOTO_LIMIT + 1)
  big.set(JPEG)
  const one = await upload(me, withImages(0), { large: big })
  assert.equal(one.status, 409)
  assert.equal(one.body.title, "사진이 너무 큽니다")
  const both = await upload(me, withImages(0), { small: big, large: big })
  assert.equal(both.status, 409)
  assert.equal(both.body.code, "IMAGE_INVALID")
  const full = await upload(me, withImages(IMAGE_MAX))
  assert.equal(full.status, 409)
  assert.equal(full.body.code, "IMAGE_LIMIT")
  const down = await upload(me, withImages(0), { state: "photo_fail" })
  assert.equal(down.status, 503)
  assert.equal(down.body.code, "STORAGE_UNAVAILABLE")
  assert.deepEqual(await keysOf(me, withImages(0)), [])
  const [q] = await sql<
    { n: number }[]
  >`select count(*)::int as n from image_delete_queue`
  assert.equal(q!.n, 0)
})

test("2MB 경계 — small · large 모두 꼭 2,097,152바이트면 201(1.14.0 나 — 한 요청 합이 Vercel 본문 4.5MB 안) · 상수도 계약 값", async () => {
  assert.equal(IMAGE_FILE_MAX, PHOTO_LIMIT)
  const me = await login()
  const edge = new Uint8Array(PHOTO_LIMIT)
  edge.set(JPEG)
  const r = await upload(me, withImages(0), { small: edge, large: edge })
  assert.equal(r.status, 201)
  assert.equal(r.body.images.length, 1)
})

test("바꾸기(replace · G8) — 5장이어도 201 · 같은 자리 · 장수 그대로 · 감사 「사진 바꿈」 · 대표를 바꾸면 새 키가 대표(감사는 같은 문구 — G22) · 빠진 키로 바꾸면 409 IMAGES_CHANGED · 키 꼴이 아니면 400", async () => {
  const me = await login()
  const id = withImages(IMAGE_MAX)
  const { keys: before, cover } = await photosOf(me, id)
  const r = await upload(me, id, { replace: before[1]! })
  assert.equal(r.status, 201)
  const after = r.body.images.map((x: { key: string }) => x.key)
  assert.equal(after.length, IMAGE_MAX)
  assert.notEqual(after[1], before[1])
  assert.deepEqual(
    after.filter((_: string, i: number) => i !== 1),
    before.filter((_, i) => i !== 1)
  )
  assert.equal(r.body.cover, cover, "대표가 아닌 사진을 바꾸면 대표 그대로")
  assert.equal(
    (await lastAudit()).summary,
    `사진 바꿈 — 2번째(모두 ${IMAGE_MAX}장)`
  )
  const at = before.indexOf(cover!)
  const c = await upload(me, id, { replace: cover! })
  assert.equal(c.status, 201)
  assert.equal(c.body.cover, c.body.images[at].key)
  assert.notEqual(c.body.cover, cover)
  assert.equal(
    (await lastAudit()).summary,
    `사진 바꿈 — ${at + 1}번째(모두 ${IMAGE_MAX}장)`
  )
  const stale = await upload(me, id, { replace: before[1]! })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, "IMAGES_CHANGED")
  // 계약 pattern 밖의 replace는 400 · 사진 그대로(이미지 새 검토 IR-06)
  const now = await keysOf(me, id)
  for (const bad of ["../../etc/passwd", "I_" + "A".repeat(26), "i_1"]) {
    const r = await upload(me, id, { replace: bad })
    assert.equal(r.status, 400, bad)
    assert.equal(r.body.code, "BAD_REQUEST")
  }
  assert.deepEqual(await keysOf(me, id), now)
})

test("고치기 — 순서 · 대표 · 빼기 200 · 감사 요약 · 409 base · baseCover 불일치 · conflict 상태 · 422 겹침 · base 밖 키 · 대표 규칙 · 400 본문", async () => {
  const me = await login()
  const id = withImages(IMAGE_MAX)
  const { keys: base, cover: baseCover } = await photosOf(me, id)
  const keys = [base[1]!, base[0]!, base[2]!, base[3]!]
  const r = await arrange(me, id, { base, baseCover, keys, cover: base[0] })
  assert.equal(r.status, 200)
  assert.deepEqual(
    r.body.images.map((x: { key: string }) => x.key),
    keys
  )
  assert.equal(r.body.cover, base[0])
  assert.equal(
    (await lastAudit()).summary,
    "사진 뺌 1장 · 사진 순서 바꿈 · 대표 사진 바꿈(모두 4장)"
  )
  const cover = base[0]!
  const stale = await arrange(me, id, { base, baseCover, keys: base, cover })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, "IMAGES_CHANGED")
  // 대표만 다르게 불러온 화면도 409
  const coverOnly = await arrange(me, id, {
    base: keys,
    baseCover: keys[2],
    keys,
    cover: keys[2],
  })
  assert.equal(coverOnly.status, 409)
  assert.equal(coverOnly.body.code, "IMAGES_CHANGED")
  const now = { base: keys, baseCover: cover }
  assert.equal(
    (await arrange(me, id, { ...now, keys, cover }, "conflict")).status,
    409
  )
  const dup = await arrange(me, id, { ...now, keys: [keys[0], keys[0]], cover })
  assert.equal(dup.status, 422)
  assert.equal(dup.body.errors[0].field, "keys")
  const outside = "i_" + "a".repeat(26)
  assert.equal(
    (await arrange(me, id, { ...now, keys: [outside], cover: outside })).status,
    422
  )
  // 대표 규칙 — keys 밖 · keys가 있는데 null · 비었는데 값
  for (const [k, c, message] of [
    [
      keys.filter((k) => k !== cover),
      cover,
      "대표는 남는 사진 중 하나여야 합니다.",
    ],
    [keys, null, "대표는 남는 사진 중 하나여야 합니다."],
    [[], cover, "사진을 모두 빼면 대표도 비워 주십시오."],
  ] as const) {
    const bad = await arrange(me, id, { ...now, keys: k, cover: c })
    assert.equal(bad.status, 422)
    assert.deepEqual(bad.body.errors, [{ field: "cover", message }])
  }
  assert.equal((await arrange(me, id, { base: "x" })).status, 400)
  // cover · baseCover 칸이 없으면 400(1.4.0 본문)
  assert.equal((await arrange(me, id, { base: keys, keys })).status, 400)
  // 고친 뒤 상세 = 응답
  assert.deepEqual(await photosOf(me, id), { keys, cover })
})

test("대표는 순서와 따로 — 대표만 바꾸면 순서 그대로 · 감사 「대표 사진 바꿈」 · 사용자 웹 요약 image = 대표(첫째가 아닌) · 상세 images 순서 그대로", async () => {
  const me = await login()
  const id = withImages(IMAGE_MAX)
  const { keys: base, cover: baseCover } = await photosOf(me, id)
  // 견본 tp-0301 — 대표는 셋째(사용자 웹 목 데이터 cover)
  assert.equal(baseCover, base[2])
  const summary = async () => {
    const list = await call(null, "GET", `/api/products?size=48`)
    return (list.body.items as { id: string; image: { key: string } }[]).find(
      (x) => x.id === id
    )?.image.key
  }
  assert.equal(await summary(), base[2])
  const r = await arrange(me, id, {
    base,
    baseCover,
    keys: base,
    cover: base[3],
  })
  assert.equal(r.status, 200)
  assert.equal((await lastAudit()).summary, "대표 사진 바꿈(모두 5장)")
  assert.deepEqual(await photosOf(me, id), { keys: base, cover: base[3] })
  assert.equal(await summary(), base[3])
  const detail = await call(null, "GET", `/api/products/${id}`)
  assert.deepEqual(
    (detail.body.images as { key: string }[]).map((x) => x.key),
    base
  )
  assert.equal(detail.body.image.key, base[3])
})

test("감사는 사진과 한 트랜잭션 — 감사 쓰기가 실패하면 올리기 · 고치기 모두 500 · 사진 그대로 · 올린 파일은 선행 큐 줄로 남아 정리 작업 몫(이미지 새 검토 IR-01)", async () => {
  const me = await login()
  const id = withImages(1)
  const before = await photosOf(me, id)
  const audits = async () =>
    (await sql<{ n: number }[]>`select count(*)::int as n from audit_log`)[0]!.n
  const queued = async () =>
    (
      await sql<
        { n: number }[]
      >`select count(*)::int as n from image_delete_queue where reason = 'upload'`
    )[0]!.n
  const a0 = await audits()
  const q0 = await queued()
  await sql`create function test_audit_fail() returns trigger language plpgsql as $$ begin raise exception '감사 쓰기 실패(시험)'; end $$`
  await sql`create trigger test_audit_fail before insert on audit_log for each row execute function test_audit_fail()`
  try {
    assert.equal((await upload(me, id)).status, 500)
    // 모두 빼기 — 감사 줄이 생기는 고치기
    const r = await arrange(me, id, {
      base: before.keys,
      baseCover: before.cover,
      keys: [],
      cover: null,
    })
    assert.equal(r.status, 500)
  } finally {
    await sql`drop trigger test_audit_fail on audit_log`
    await sql`drop function test_audit_fail()`
  }
  assert.deepEqual(await photosOf(me, id), before)
  assert.equal(await audits(), a0)
  assert.equal(await queued(), q0 + 1)
})

test("사진만 바꾼 뒤 엑셀 반영 200 — 사진은 products 줄 밖이라 미리 보기 지문이 흔들리지 않는다(설계안 §1 ②)", async () => {
  const me = await login()
  const id = withImages(0)
  const sku = fixture.products.find((p) => p.id === id)!.sku
  const get = await done(
    await app.request(`/api/admin/excel/products?q=${sku}`, {
      headers: { cookie: me },
    })
  )
  const csv = typeof get.body === "string" ? get.body : JSON.stringify(get.body)
  const lines = csv.split("\r\n")
  const cells = lines[1]!.split(",")
  cells[9] = "88888"
  lines[1] = cells.join(",")
  const preview = await done(
    await app.request("/api/admin/excel/products/preview", {
      method: "POST",
      headers: { cookie: me, "content-type": "application/json" },
      body: JSON.stringify({ csv: lines.join("\r\n") }),
    })
  )
  assert.equal(preview.status, 200)
  assert.equal((await upload(me, id)).status, 201)
  const apply = await done(
    await app.request("/api/admin/excel/products/apply", {
      method: "POST",
      headers: {
        cookie: me,
        "content-type": "application/json",
        "Idempotency-Key": "img-excel-1",
      },
      body: JSON.stringify({ token: preview.body.token }),
    })
  )
  assert.equal(apply.status, 200)
})

test("시험 약속 정리 — 시계를 모두 8일 옮기면 뺀 사진 파일 · 큐 줄이 지워진다 · 7일이면 그대로", async () => {
  const me = await login()
  const id = withImages(IMAGE_MAX)
  const { keys: base, cover } = await photosOf(me, id)
  const gone = base[4]!
  assert.equal(
    (
      await arrange(me, id, {
        base,
        baseCover: cover,
        keys: base.slice(0, 4),
        cover,
      })
    ).status,
    200
  )
  const sweep = async () =>
    (
      await done(
        await app.request("/api/admin/review/jobs/image-sweep", {
          method: "POST",
        })
      )
    ).body.deleted as number
  // 시험 시계 — 지금 옮김에 days를 더한다(testSetClock shiftDays — 누적)
  const shift = (days: number) =>
    call(null, "POST", "/api/review/clock", { shiftDays: days })
  const media = `/media/p/${gone}/small.jpg`
  assert.equal((await app.request(media)).status, 200)
  assert.equal((await shift(7)).status, 200)
  assert.equal(await sweep(), 0)
  assert.equal((await app.request(media)).status, 200)
  // 모두 8일 — 유예(DELETE_GRACE_MS)가 막 지난 때
  assert.equal((await shift(1)).status, 200)
  assert.equal(await sweep(), 1)
  assert.equal((await app.request(media)).status, 404)
})
