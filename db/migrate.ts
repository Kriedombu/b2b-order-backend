// 마이그레이션 실행기 — db/migrations/NNNN_이름.sql을 이름 순으로 한 번씩 적용하고, 적용한 이름을 schema_migrations에 남긴다
// - 모두 한 트랜잭션에서 적용한다(PostgreSQL은 DDL도 트랜잭션 안) — 하나라도 실패하면 아무것도 적용되지 않는다
// - 트랜잭션 안에서 못 쓰는 문장(CREATE INDEX CONCURRENTLY 등)은 넣지 않는다
// - 둘이 동시에 돌면 권고 잠금(pg_advisory_xact_lock)으로 줄을 세운다
// - `.sql`인데 이름 꼴(NNNN_소문자.sql)이 틀리면 아무것도 적용하지 않고 멈춘다 — 조용히 건너뛰면 그 변경이 영영 빠진다. `.sql`이 아닌 파일(설명 등)은 무시한다
// 직접 실행: pnpm db:migrate(설정의 DATABASE_URL). 시험은 test/helpers.ts의 useTestDb()가 시험 DB에 부른다
import { readFile, readdir } from "node:fs/promises"

import type { Sql } from "postgres"

export const MIGRATIONS_DIR = new URL("./migrations/", import.meta.url)
const FILE = /^\d{4}_[a-z0-9_-]+\.sql$/
/** 권고 잠금 열쇠 — 이 레포의 마이그레이션 전용(아무 수) */
const LOCK_KEY = 72_001

export async function migrate(
  sql: Sql,
  dir: URL = MIGRATIONS_DIR
): Promise<string[]> {
  const names = await readdir(dir)
  const misnamed = names.filter((f) => f.endsWith(".sql") && !FILE.test(f))
  if (misnamed.length)
    throw new Error(
      `마이그레이션 이름 꼴이 틀렸다(NNNN_소문자.sql — 숫자 네 자리 · 소문자 · 숫자 · _ · -): ${misnamed.join(", ")}`
    )
  const files = names.filter((f) => FILE.test(f)).sort()
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`
    await tx`
      create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )`
    const rows = await tx<
      { name: string }[]
    >`select name from schema_migrations`
    const done = new Set(rows.map((r) => r.name))
    const applied: string[] = []
    for (const file of files) {
      if (done.has(file)) continue
      await tx.unsafe(await readFile(new URL(file, dir), "utf8"))
      await tx`insert into schema_migrations (name) values (${file})`
      applied.push(file)
    }
    return applied
  })
}

if (import.meta.main) {
  const { sql } = await import("../src/db.ts")
  const applied = await migrate(sql)
  console.log(
    applied.length ? `적용: ${applied.join(", ")}` : "적용할 마이그레이션 없음"
  )
  await sql.end()
}
