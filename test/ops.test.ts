// 운영 명령 — 첫 관리자 초대(W7 · 계약 밖 · scripts/ops.ts invite-owner) — 견본이 아닌 최고 관리자가 없을 때만 한 번 · 둘이 함께여도 하나 · 초대 메일 · 감사 기록(운영자만)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { inviteOwner, reinviteOwner } from "../src/admin/platform.ts"
import { seedAdmin } from "../src/admin/seed.ts"
import { useTestDb } from "./helpers.ts"

process.env.REVIEW_MODE = "0"
const { sql } = await useTestDb()
const OP = { name: "운영 명령", email: "ops:tester@host" }
beforeEach(async () => {
  await sql.begin((tx) => seedAdmin(tx))
  await sql`delete from mail_outbox where audience = 'admin'`
})

test("견본만 있으면 초대 — 최고 관리자 · 초대됨 · 견본 아님 · 초대 메일(링크 토큰) · 감사 기록에 운영자", async () => {
  const r = await inviteOwner(
    sql,
    { email: " Owner@Daren.CO.kr ", name: "대런 대표" },
    OP
  )
  assert.ok(r.ok)
  const [a] = await sql<
    { role: string; status: string; sample: boolean; email: string }[]
  >`select role, status, sample, email from admins where id = ${r.id}`
  assert.deepEqual(a, {
    role: "super_admin",
    status: "invited",
    sample: false,
    email: "owner@daren.co.kr",
  })
  const mails = await sql<{ to_addr: string; body: string }[]>`
    select to_addr, body from mail_outbox where audience = 'admin'`
  assert.equal(mails.length, 1)
  assert.equal(mails[0]!.to_addr, "owner@daren.co.kr")
  assert.match(
    mails[0]!.body,
    /운영자님이 대런 대표님을 .*\/invite#token=[\w-]+/
  )
  const [log] = await sql<{ actor_email: string; target_id: string }[]>`
    select actor_email, target_id from audit_log
    where action = 'admin.invite' and target_id = ${r.id}`
  assert.deepEqual(log, { actor_email: OP.email, target_id: r.id })
})

test("이미 최고 관리자가 있으면 거절 · 이미 있는 이메일이면 거절 · 꼴이 틀리면 거절", async () => {
  assert.ok(
    (await inviteOwner(sql, { email: "a@naran.kr", name: "가" }, OP)).ok
  )
  const again = await inviteOwner(sql, { email: "b@naran.kr", name: "나" }, OP)
  assert.equal(again.ok, false)
  assert.match((again as { reason: string }).reason, /이미 최고 관리자/)
  await sql.begin((tx) => seedAdmin(tx))
  const taken = await inviteOwner(
    sql,
    { email: "admin@example.com", name: "다" },
    OP
  )
  assert.match((taken as { reason: string }).reason, /이미 관리자 목록/)
  for (const bad of [
    { email: "nope", name: "라" },
    { email: "c@naran.kr", name: " " },
  ])
    assert.equal((await inviteOwner(sql, bad, OP)).ok, false)
})

test("둘이 함께 불러도 하나만 — 권고 잠금", async () => {
  // 그냥 함께 보내면 하나가 끝난 뒤 다음이 시작해 겹치지 않는다 — 다른 연결이 감사 표를 잡아 셋을 한가운데(감사 쓰기)에 세운다
  const hold = await sql.reserve()
  await hold`begin`
  await hold`lock table audit_log in exclusive mode`
  const all = Promise.all(
    ["x@naran.kr", "y@naran.kr", "z@naran.kr"].map((email) =>
      inviteOwner(sql, { email, name: "동시" }, OP)
    )
  )
  await new Promise((r) => setTimeout(r, 300))
  await hold`commit`
  hold.release()
  const rs = await all
  assert.equal(rs.filter((r) => r.ok).length, 1)
  const [n] = await sql<{ n: number }[]>`
    select count(*)::int as n from admins where role = 'super_admin' and not sample`
  assert.equal(n!.n, 1)
})

test("다시 초대 — 비밀번호 · 세션을 지우고 새 링크 · 앞 링크는 못 씀 · 감사 기록에 운영자", async () => {
  const first = await inviteOwner(
    sql,
    { email: "o@naran.kr", name: "대표" },
    OP
  )
  assert.ok(first.ok)
  await sql`update admins set status = 'active', password_hash = 'scrypt$old' where id = ${first.id}`
  await sql`insert into admin_sessions (token_hash, admin_id, expires_at)
    values ('t-reinvite', ${first.id}, now() + interval '1 day')`
  const [before] = await sql<{ token_hash: string }[]>`
    select token_hash from admin_invites where admin_id = ${first.id}`

  const r = await reinviteOwner(sql, { email: " O@Naran.KR " }, OP)
  assert.ok(r.ok)
  assert.equal(r.id, first.id)

  const [a] = await sql<{ status: string; password_hash: string | null }[]>`
    select status, password_hash from admins where id = ${first.id}`
  assert.deepEqual(a, { status: "invited", password_hash: null })
  const sessions =
    await sql`select 1 from admin_sessions where admin_id = ${first.id}`
  assert.equal(sessions.length, 0)
  const invites = await sql<{ token_hash: string }[]>`
    select token_hash from admin_invites where admin_id = ${first.id}`
  assert.equal(invites.length, 1)
  assert.notEqual(invites[0]!.token_hash, before!.token_hash)
  const mails = await sql<{ body: string }[]>`
    select body from mail_outbox where audience = 'admin' order by id`
  assert.equal(mails.length, 2)
  assert.match(mails[1]!.body, /다시 보낸 초대 메일.*\n?.*\/invite#token=/s)
  const [log] = await sql<{ actor_email: string }[]>`
    select actor_email from audit_log
    where action = 'admin.invite' and target_id = ${first.id} order by n desc limit 1`
  assert.equal(log!.actor_email, OP.email)
})

test("다시 초대 거절 — 없는 이메일 · 견본 · 최고 관리자가 아님 · 비활성", async () => {
  assert.equal(
    (await reinviteOwner(sql, { email: "none@naran.kr" }, OP)).ok,
    false
  )
  const [sample] = await sql<{ email: string }[]>`
    select email from admins where sample and role = 'super_admin' limit 1`
  assert.equal(
    (await reinviteOwner(sql, { email: sample!.email }, OP)).ok,
    false
  )
  const first = await inviteOwner(
    sql,
    { email: "d@naran.kr", name: "대표" },
    OP
  )
  assert.ok(first.ok)
  await sql`update admins set status = 'disabled' where id = ${first.id}`
  assert.equal(
    (await reinviteOwner(sql, { email: "d@naran.kr" }, OP)).ok,
    false
  )
  await sql`update admins set status = 'active', role = 'operator' where id = ${first.id}`
  assert.equal(
    (await reinviteOwner(sql, { email: "d@naran.kr" }, OP)).ok,
    false
  )
})
