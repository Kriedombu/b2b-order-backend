// 운영 명령 status — 끝난 메일에 남은 토큰을 세고(R-05) · 값은 내지 않는다
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { opsStatus } from "../src/ops-status.ts"
import { useTestDb } from "./helpers.ts"

const { sql } = await useTestDb()
const SECRET = "abc123secrettoken"
const add = (status: string, body: string) =>
  sql`insert into mail_outbox (to_addr, subject, body, sent_at, status, delivered_at)
    values ('person@naran.example', '제목', ${body}, now() - interval '3 seconds', ${status}, ${status === "sent" ? sql`now()` : null})`

beforeEach(async () => {
  await sql`delete from mail_outbox`
})

test("끝난 줄의 토큰 — 가려진 것 · 남은 것을 센다 · 대기 줄은 세지 않는다 · 값 · 주소는 내지 않는다", async () => {
  await add("sent", "링크 /invite#token=***")
  await add("failed", "링크 /password-reset?token=***")
  await add("pending", `링크 /invite#token=${SECRET}`)
  let s = await opsStatus(sql)
  assert.deepEqual(s.token, { exposed: 0, masked: 2 })
  assert.deepEqual(s.mail, { failed: 1, pending: 1, sent: 1 })
  assert.ok((s.lastDeliveryMs ?? 0) >= 2000)
  assert.ok(s.connections.max > 0)
  await add("sent", `링크 /invite#token=${SECRET}`)
  s = await opsStatus(sql)
  assert.equal(s.token.exposed, 1)
  const out = JSON.stringify(s)
  assert.ok(!out.includes(SECRET) && !out.includes("naran.example"))
})
