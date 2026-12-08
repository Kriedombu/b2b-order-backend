// 직접 주소 막기 — 공유 비밀이 설정된 앱. 설정은 앱을 불러오기 전에(src/app.ts가 불러올 때 읽는다)
import assert from "node:assert/strict"
import { test } from "node:test"

import { useTestDb } from "./helpers.ts"

const SECRET = "t".repeat(40)
process.env.INTERNAL_SECRET = SECRET
const { app } = await useTestDb()
// 시험용 주소 — 막기가 「/health 말고 모두」에 걸리는지 보려고
app.get("/__probe", (c) => c.json({ ok: true }))

test("공유 비밀 머리글이 없거나 틀리면 403 problem+json(DIRECT_ACCESS) · 값은 응답에 없다", async () => {
  for (const headers of [{}, { "x-internal-secret": "wrong" }] as Record<
    string,
    string
  >[]) {
    const res = await app.request("/__probe", { headers })
    assert.equal(res.status, 403)
    assert.match(
      res.headers.get("content-type") ?? "",
      /application\/problem\+json/
    )
    const text = await res.text()
    assert.equal((JSON.parse(text) as { code?: string }).code, "DIRECT_ACCESS")
    assert.ok(!text.includes(SECRET))
  }
})

test("맞는 머리글이면 통과", async () => {
  const res = await app.request("/__probe", {
    headers: { "x-internal-secret": SECRET },
  })
  assert.equal(res.status, 200)
})

test("경로에 퍼센트 인코딩이 있으면 없는 주소(404) — 프론트 Proxy의 날 경로 막이를 비켜 가지 못한다(W6 재검토 R-02)", async () => {
  const init = {
    method: "POST",
    headers: {
      "x-internal-secret": SECRET,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: "a@b.c", password: "x" }),
  }
  assert.equal((await app.request("/api/admin/session", init)).status, 401)
  for (const p of ["/api/%61dmin/session", "/api/admin/%73ession"])
    assert.equal((await app.request(p, init)).status, 404, p)
})

test("로컬 이미지(/media — fs 저장소)는 머리글 없이 받는다 · 키 꼴 · 크기 이름이 아니면 404 · 없는 파일 404", async () => {
  const { getStore, newImageKey } = await import("../src/storage.ts")
  const key = newImageKey()
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 9])
  await getStore().put(key, { small: jpeg, large: jpeg })
  const res = await app.request(`/media/p/${key}/small.jpg`)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "image/jpeg")
  assert.match(res.headers.get("cache-control") ?? "", /immutable/)
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), jpeg)
  for (const p of [
    `/media/p/${newImageKey()}/small.jpg`,
    `/media/p/${key}/medium.jpg`,
    "/media/p/i_bad/small.jpg",
    `/media/p/${key}/../../etc/passwd`,
  ])
    assert.equal((await app.request(p)).status, 404, p)
  // /media 밖은 그대로 막힌다
  assert.equal((await app.request("/mediax")).status, 403)
})

test("/health는 머리글 없이도 통과(배포처 상태 확인)", async () => {
  const res = await app.request("/health")
  assert.equal(res.status, 200)
})
