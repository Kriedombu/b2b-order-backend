// 예약 작업 주소(W7 1b — 계약 밖 · 운영용) — 배포처 예약 작업이 POST /jobs/expire · /jobs/sweep을 부른다. 작업 비밀만 받는다 · 여럿이 불러도 한 번
// 일반 실행(검토 모드 꺼짐) · 두 작업 모두 이 프로세스에서 끔(EXPIRE_JOB=0 · IMAGE_SWEEP=0) · 표면별 비밀. 설정은 앱을 불러오기 전에
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { seed } from "../src/seed.ts"
import { useTestDb } from "./helpers.ts"

const JOB = "j".repeat(40)
const WEB = "w".repeat(40)
const ADMIN = "a".repeat(40)
Object.assign(process.env, {
  REVIEW_MODE: "0",
  EXPIRE_JOB: "0",
  IMAGE_SWEEP: "0",
  JOB_SECRET: JOB,
  INTERNAL_SECRET_WEB: WEB,
  INTERNAL_SECRET_ADMIN: ADMIN,
})
const { app, sql } = await useTestDb()
beforeEach(() => seed(sql, Date.now()))

const post = (path: string, secret?: string) =>
  app.request(path, {
    method: "POST",
    headers: secret ? { "x-internal-secret": secret } : {},
  })
const statusOf = async (id: string) =>
  (
    await sql<{ status: string }[]>`select status from orders where id = ${id}`
  )[0]!.status

test("작업 비밀이 아니면 403 — 머리글 없음 · 사용자 웹 비밀 · 어드민 비밀 · 틀린 값", async () => {
  for (const p of ["/jobs/expire", "/jobs/sweep"])
    for (const s of [undefined, WEB, ADMIN, "x".repeat(40)]) {
      const res = await post(p, s)
      assert.equal(res.status, 403, `${p} ${s?.[0]}`)
      assert.ok(!(await res.text()).includes(JOB))
    }
  // 작업 비밀로 계약 연산은 부르지 못한다
  const res = await app.request("/api/settings", {
    headers: { "x-internal-secret": JOB },
  })
  assert.equal(res.status, 403)
  assert.equal(await statusOf("or-02"), "awaiting_payment")
})

test("POST /jobs/expire — 기한 지난 or-02만 자동 취소 · 두 번째는 0 · GET은 없는 주소", async () => {
  const first = await post("/jobs/expire", JOB)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { canceled: 1 })
  assert.equal(await statusOf("or-02"), "auto_canceled")
  assert.equal(await statusOf("or-01"), "awaiting_payment")
  assert.deepEqual(await (await post("/jobs/expire", JOB)).json(), {
    canceled: 0,
  })
  const get = await app.request("/jobs/expire", {
    headers: { "x-internal-secret": JOB },
  })
  assert.equal(get.status, 404)
})

test("여럿이 함께 불러도 한 번 — 합이 1 · 취소 메일 한 통", async () => {
  const rs = await Promise.all(
    [1, 2, 3].map(async () => post("/jobs/expire", JOB))
  )
  const sum = (
    await Promise.all(
      rs.map(async (r) => ((await r.json()) as { canceled: number }).canceled)
    )
  ).reduce((a, n) => a + n, 0)
  assert.equal(sum, 1)
  const [mail] = await sql<{ n: number }[]>`
    select count(*)::int as n from mail_outbox where subject like '%입금 기한이 지나%'`
  assert.equal(mail!.n, 1)
})

test("POST /jobs/sweep — 기한 지난 큐 줄만 지운다 · 기한 안의 줄은 남는다", async () => {
  await sql`delete from image_delete_queue`
  await sql`insert into image_delete_queue (key, due_at, reason) values
    ('i_aaaaaaaaaaaaaaaaaaaaaaaaaa', now() - interval '1 minute', 'detached'),
    ('i_bbbbbbbbbbbbbbbbbbbbbbbbbb', now() + interval '1 day', 'detached')`
  const res = await post("/jobs/sweep", JOB)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { deleted: 1, failed: 0 })
  const left = await sql<{ key: string }[]>`select key from image_delete_queue`
  assert.deepEqual(
    left.map((r) => r.key),
    ["i_bbbbbbbbbbbbbbbbbbbbbbbbbb"]
  )
})

test("데모가 아니면 /jobs/demo-reset은 없는 주소(작업 비밀이 맞아도 404 · 1.14.0)", async () => {
  const res = await post("/jobs/demo-reset", JOB)
  assert.equal(res.status, 404)
})
