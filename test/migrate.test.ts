import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { pathToFileURL } from "node:url"

import { migrate } from "../db/migrate.ts"
import { useTestDb } from "./helpers.ts"

const { sql } = await useTestDb()

/** 임시 폴더에 마이그레이션 파일들 — 시험이 끝나면 지운다 */
async function dirWith(files: Record<string, string>): Promise<URL> {
  const dir = await mkdtemp(path.join(tmpdir(), "migrate-test-"))
  for (const [name, body] of Object.entries(files))
    await writeFile(path.join(dir, name), body)
  after(() => rm(dir, { recursive: true, force: true }))
  return pathToFileURL(dir + path.sep)
}

async function cleanup(names: string[], tables: string[]) {
  for (const table of tables) await sql.unsafe(`drop table if exists ${table}`)
  await sql`delete from schema_migrations where name in ${sql(names)}`
}

test("새 파일만 이름 순으로 한 번씩 — 두 번째 실행은 아무것도 적용하지 않는다", async () => {
  const names = ["9001_first.sql", "9002_second.sql"]
  const dir = await dirWith({
    // 한 파일에 문장 여럿
    "9001_first.sql":
      "create table mt_first (id int); insert into mt_first values (1);",
    "9002_second.sql": "create table mt_second (id int);",
    "notes.txt": "마이그레이션이 아니다 — 무시",
  })
  try {
    assert.deepEqual(await migrate(sql, dir), names)
    assert.deepEqual(await migrate(sql, dir), [])
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n from mt_first`
    assert.equal(row?.n, 1)
  } finally {
    await cleanup(names, ["mt_first", "mt_second"])
  }
})

test("이름 꼴이 틀린 .sql이 있으면 아무것도 적용하지 않고 이름을 담아 멈춘다 — .sql이 아닌 파일은 무시", async () => {
  const names = ["9201_fine.sql", "9202_AddUser.sql", "922_short.sql"]
  const tables = ["mt_fine", "mt_upper", "mt_short"]
  const dir = await dirWith({
    "9201_fine.sql": "create table mt_fine (id int);",
    "9202_AddUser.sql": "create table mt_upper (id int);",
    "922_short.sql": "create table mt_short (id int);",
    "README.md": "설명 — 무시",
  })
  try {
    await assert.rejects(migrate(sql, dir), (e: Error) => {
      assert.match(e.message, /9202_AddUser\.sql/)
      assert.match(e.message, /922_short\.sql/)
      assert.doesNotMatch(e.message, /9201_fine|README/)
      return true
    })
    const [row] = await sql<{ t: string | null }[]>`
      select to_regclass('mt_fine')::text as t`
    assert.equal(row?.t, null)
  } finally {
    // 막지 못한 판(위반 주입)이 남긴 것까지 지운다 — 시험 DB를 같이 쓴다
    await cleanup(names, tables)
  }
})

test("하나라도 실패하면 아무것도 적용되지 않는다(한 트랜잭션)", async () => {
  const names = ["9101_ok.sql", "9102_bad.sql"]
  const dir = await dirWith({
    "9101_ok.sql": "create table mt_ok (id int);",
    "9102_bad.sql": "create tabel oops;",
  })
  try {
    await assert.rejects(migrate(sql, dir))
    const [row] = await sql<{ t: string | null }[]>`
      select to_regclass('mt_ok')::text as t`
    assert.equal(row?.t, null)
    const recorded = await sql`
      select name from schema_migrations where name in ${sql(names)}`
    assert.equal(recorded.length, 0)
  } finally {
    await cleanup(names, ["mt_ok"])
  }
})
