// 데모 정각 되돌림 Worker(deploy/demo/worker/index.js) — Node에서 가짜 fetch로: 주소 · 머리글 · 5xx 한 번 다시 · 4xx는 바로 실패 · 비밀은 오류 글에 없다 · fetch는 404
// 실제 Cron · Cloudflare 실행은 배포 때 실측(docs/데모-배포.md)
import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"

import { readFileSync } from "node:fs"

import worker, {
  RESET_CRON,
  WARM_CRON,
  resetDemo,
  warmDemo,
  // @ts-expect-error -- Worker는 타입 없는 JS(Cloudflare 런타임 · tsc 범위 밖)
} from "../deploy/demo/worker/index.js"

const env = {
  BACKEND_URL: "https://demo-backend.example",
  JOB_SECRET: "j".repeat(40),
  WEB_URL: "https://demo-web.example",
  ADMIN_URL: "https://demo-admin.example",
}
const realFetch = globalThis.fetch
// Worker의 console 줄은 모아 둔다 — 시험 실행기의 직렬화 출력과 섞이면 「Unable to deserialize cloned data」로 파일이 깨졌다(실측 4번 중 3번)
const realLog = console.log
const logs: string[] = []
beforeEach(() => {
  console.log = (...a: unknown[]) => void logs.push(a.join(" "))
})
afterEach(() => {
  globalThis.fetch = realFetch
  console.log = realLog
})
function fake(statuses: number[]) {
  const calls: { url: string; init: RequestInit }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    const status = statuses.shift() ?? 200
    return new Response(status < 300 ? '{"removed":0}' : "x", { status })
  }) as typeof fetch
  return calls
}

test("POST <BACKEND_URL>/jobs/demo-reset · 머리글 x-internal-secret = JOB_SECRET · 본문을 돌려준다", async () => {
  const calls = fake([200])
  assert.equal(await resetDemo(env, 0), '{"removed":0}')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, "https://demo-backend.example/jobs/demo-reset")
  assert.equal(calls[0]!.init.method, "POST")
  assert.deepEqual(calls[0]!.init.headers, {
    "x-internal-secret": env.JOB_SECRET,
  })
})

test("5xx면 한 번 다시 · 둘 다 실패면 던진다(비밀 없이) · 4xx(비밀 틀림 403 · 데모 아님 404)는 다시 부르지 않고 실패", async () => {
  const twice = fake([503, 200])
  await resetDemo(env, 0)
  assert.equal(twice.length, 2)
  assert.ok(logs.some((l) => l.includes("실패 503")))
  fake([500, 500])
  await assert.rejects(
    () => resetDemo(env, 0),
    (e: Error) =>
      /실패 500/.test(e.message) && !e.message.includes(env.JOB_SECRET)
  )
  for (const s of [403, 404]) {
    const c = fake([s])
    await assert.rejects(() => resetDemo(env, 0), new RegExp(`실패 ${s}`))
    assert.equal(c.length, 1)
  }
  await assert.rejects(() => resetDemo({ BACKEND_URL: "" }, 0), /JOB_SECRET/)
})

test("scheduled는 되돌림을 waitUntil에 맡긴다 · fetch(주소로 부르기)는 404", async () => {
  fake([200])
  const waits: Promise<unknown>[] = []
  await worker.scheduled({}, env, {
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  })
  assert.equal(waits.length, 1)
  await waits[0]
  const res = (await worker.fetch()) as Response
  assert.equal(res.status, 404)
})

test("5분 깨우기 — 웹 첫 화면 · 어드민 로그인을 GET(비밀 머리글 없음) · 하나라도 2xx 아니면 던진다", async () => {
  const calls = fake([200, 200])
  await warmDemo(env)
  assert.deepEqual(calls.map((c) => c.url).sort(), [
    "https://demo-admin.example/login",
    "https://demo-web.example/",
  ])
  for (const c of calls) {
    assert.equal(c.init.method, "GET")
    assert.equal(c.init.headers, undefined)
  }
  fake([200, 503])
  await assert.rejects(() => warmDemo(env), /깨우기 실패/)
  await assert.rejects(() => warmDemo({ ...env, WEB_URL: "" }), /WEB_URL/)
})

test("scheduled는 cron 글로 가른다 — WARM_CRON이면 깨우기(되돌림 POST 없음) · RESET_CRON이면 되돌림 · wrangler.toml crons와 같은 글", async () => {
  const warm = fake([200, 200])
  const waits: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) }
  await worker.scheduled({ cron: WARM_CRON }, env, ctx)
  await waits[0]
  assert.ok(warm.every((c) => c.init.method === "GET"))
  const reset = fake([200])
  await worker.scheduled({ cron: RESET_CRON }, env, ctx)
  await waits[1]
  assert.equal(reset[0]!.url, "https://demo-backend.example/jobs/demo-reset")
  const toml = readFileSync(
    new URL("../deploy/demo/worker/wrangler.toml", import.meta.url),
    "utf8"
  )
  assert.match(toml, /crons = \["0 \* \* \* \*", "\*\/5 \* \* \* \*"\]/)
  assert.equal(RESET_CRON, "0 * * * *")
  assert.equal(WARM_CRON, "*/5 * * * *")
})
