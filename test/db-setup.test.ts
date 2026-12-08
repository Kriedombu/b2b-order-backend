// DB 준비(W7 · D2 나 — scripts/db-setup.ts) — 환경마다 역할 · DB · 복구 실연 DB · 다른 환경 역할은 접속 못 함 · 다시 돌려도 같음 · 비밀번호 바꾸기 · 실연 DB 지우기
// 로컬 컨테이너의 관리 계정(시험 DB 주소의 계정)으로 시험용 이름(t_setup_*)을 만들고 끝에 지운다
import assert from "node:assert/strict"
import { after, test } from "node:test"

import postgres from "postgres"

import { parseTargets, setup } from "../scripts/db-setup.ts"

// 관리 연결은 따로(시험 도우미의 연결은 그쪽 after가 먼저 닫는다)
const base = new URL(process.env.TEST_DATABASE_URL ?? "")
const sql = postgres(base.toString(), { max: 1, onnotice: () => {} })
const urlOf = (role: string, pw: string, db: string) => {
  const u = new URL(base)
  u.username = role
  u.password = pw
  u.pathname = `/${db}`
  return u.toString()
}
const env = {
  T_STG_URL: urlOf("t_setup_stg_app", "s".repeat(40), "t_setup_stg"),
  T_PROD_URL: urlOf("t_setup_prod_app", "p".repeat(40), "t_setup_prod"),
}
const T = parseTargets(JSON.stringify(["T_STG_URL", "T_PROD_URL"]), env)
const PW = { stg: "s".repeat(40), prod: "p".repeat(40) }
const canConnect = async (url: string) => {
  const c = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 5 })
  try {
    await c`select 1`
    return true
  } catch (e) {
    return (e as Error).message
  } finally {
    await c.end()
  }
}
after(async () => {
  for (const t of T) {
    for (const d of [t.db, `${t.db}_drill`])
      await sql.unsafe(`drop database if exists "${d}" with (force)`)
    await sql.unsafe(`drop role if exists "${t.role}"`)
  }
  await sql.end()
})

test("환경마다 역할 · DB · 실연 DB — 제 DB엔 붙고 다른 환경 DB엔 못 붙는다 · 다시 돌려도 같다", async () => {
  const done = await setup(sql, T)
  assert.equal(done.length, 4)
  assert.equal(await canConnect(urlOf(T[0]!.role, PW.stg, T[0]!.db)), true)
  assert.equal(
    await canConnect(urlOf(T[0]!.role, PW.stg, `${T[0]!.db}_drill`)),
    true
  )
  assert.match(
    String(await canConnect(urlOf(T[0]!.role, PW.stg, T[1]!.db))),
    /permission denied for database/
  )
  assert.match(
    String(await canConnect(urlOf(T[1]!.role, PW.prod, T[0]!.db))),
    /permission denied for database/
  )
  const [o] = await sql<{ owner: string }[]>`
    select pg_get_userbyid(datdba) as owner from pg_database where datname = 't_setup_prod'`
  assert.equal(o!.owner, "t_setup_prod_app")
  assert.equal((await setup(sql, T)).length, 4)
})

test("비밀번호 바꾸기 — 옛 값은 안 되고 새 값은 된다 · 짧거나 꼴이 틀리면 멈춤 · 값은 오류 글에 없다", async () => {
  await setup(sql, T)
  const next = "n".repeat(40)
  await setup(sql, [{ ...T[0]!, password: next }])
  assert.notEqual(await canConnect(urlOf(T[0]!.role, PW.stg, T[0]!.db)), true)
  assert.equal(await canConnect(urlOf(T[0]!.role, next, T[0]!.db)), true)
  assert.throws(
    () => parseTargets('["X"]', { X: urlOf("r_ok", "short", "d_ok") }),
    (e: Error) =>
      /32자보다 짧다/.test(e.message) && !e.message.includes("short")
  )
  assert.throws(
    () =>
      parseTargets('["X"]', { X: urlOf("r_ok", "q".repeat(40), "bad-name") }),
    /꼴이 틀렸다/
  )
  assert.throws(() => parseTargets('["x y"]', {}), /이름이 틀렸다/)
  assert.throws(() => parseTargets('["NOPE"]', {}), /없거나 주소가 아니다/)
  assert.throws(() => parseTargets("[]", {}), /비었다/)
})

test("--drop-drill — 실연 DB만 지운다", async () => {
  await setup(sql, T)
  await setup(sql, T, { dropDrill: true })
  const rows = await sql<{ d: string }[]>`
    select datname as d from pg_database where datname like 't_setup_%' order by 1`
  assert.deepEqual(
    rows.map((r) => r.d),
    ["t_setup_prod", "t_setup_stg"]
  )
})
