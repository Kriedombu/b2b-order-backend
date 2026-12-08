// 백업 · 복구 실연 — 시험 DB를 덤프하고 임시 DB에 복원해 행 수를 대조한다. pg_dump가 PATH에 없으면 같은 판 이미지를 docker로 띄운다(scripts/lib-pg-tools.ts)
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"

import { readFile, writeFile } from "node:fs/promises"

import postgres from "postgres"

import { backup, schemaOf, uploadDump } from "../scripts/db-backup.ts"
import {
  downloadDump,
  drillUrlOf,
  dropAttOption,
  headImages,
  restoreDrill,
} from "../scripts/db-restore-drill.ts"
import { SEED_IMAGES, seed } from "../src/seed.ts"
import { objectName } from "../src/storage.ts"
import { useTestDb } from "./helpers.ts"

const { sql } = await useTestDb()
const url = process.env.TEST_DATABASE_URL ?? ""
const dir = await mkdtemp(path.join(tmpdir(), "backup-test-"))
after(() => rm(dir, { recursive: true, force: true }))

test("백업 → 복구 실연: 테이블마다 행 수가 같다 · 덤프 뒤 원본이 바뀌면 다르다고 잡는다", async () => {
  await sql`drop table if exists bk_items`
  await sql`create table bk_items (id int primary key, name text)`
  await sql`insert into bk_items values (1, 'a'), (2, 'b'), (3, 'c')`
  try {
    const b = await backup(url, path.join(dir, "t.dump"))
    assert.ok(b.bytes > 0)
    const same = await restoreDrill(url, b.file)
    assert.deepEqual(same.mismatched, [])
    assert.equal(same.restored.bk_items, 3)
    await sql`delete from bk_items where id = 3`
    const changed = await restoreDrill(url, b.file)
    assert.deepEqual(changed.mismatched, ["bk_items"])
    // 임시 DB는 남지 않는다
    const left =
      await sql`select datname from pg_database where datname like 'restore_drill_%'`
    assert.equal(left.length, 0)
  } finally {
    await sql`drop table if exists bk_items`
  }
})

test("스키마 하나만 덤프(BACKUP_SCHEMA=public — Supabase) → 미리 만든 빈 DB(RESTORE_DRILL_URL)에 복원: public 행 수 같음 · 다른 스키마는 따라오지 않음", async () => {
  const drillDb = `bk_schema_${Date.now()}`
  const drillUrl = (() => {
    const u = new URL(url)
    u.pathname = `/${drillDb}`
    return u.toString()
  })()
  await sql`drop schema if exists bk_other cascade`
  await sql`create schema bk_other`
  await sql`create table bk_other.items (id int primary key)`
  await sql`insert into bk_other.items values (1)`
  await sql`drop table if exists bk_items`
  await sql`create table bk_items (id int primary key)`
  await sql`insert into bk_items values (1), (2)`
  await sql.unsafe(`create database "${drillDb}"`)
  try {
    const b = await backup(url, path.join(dir, "s.dump"), { schema: "public" })
    const r = await restoreDrill(url, b.file, drillUrl)
    assert.deepEqual(r.mismatched, [])
    assert.equal(r.restored.bk_items, 2)
    const t = postgres(drillUrl, { onnotice: () => {}, max: 1 })
    try {
      const other =
        await t`select 1 from information_schema.schemata where schema_name = 'bk_other'`
      assert.equal(other.length, 0, "public 밖 스키마는 덤프에 없다")
    } finally {
      await t.end()
    }
  } finally {
    await sql.unsafe(`drop database if exists "${drillDb}" with (force)`)
    await sql`drop schema if exists bk_other cascade`
    await sql`drop table if exists bk_items`
  }
})

test("열 옵션 빼기(Supabase pg_attver) — 그 꼴의 줄만 뺀다 · 따옴표 열 이름도 · 다른 옵션과 섞이면 멈춘다 · 다른 줄은 그대로", () => {
  const text = [
    "CREATE TABLE public.banners (",
    "    id text NOT NULL",
    ");",
    "ALTER TABLE ONLY public.banners ALTER COLUMN id SET (pg_attver=84658784);",
    'ALTER TABLE ONLY public.banners ALTER COLUMN "position" SET (pg_attver=84658784);',
    "ALTER TABLE ONLY public.banners ALTER COLUMN id SET (n_distinct=5);",
    "COPY public.banners (id) FROM stdin;",
    "b1",
    "\\.",
  ].join("\n")
  const r = dropAttOption(text, "pg_attver")
  assert.equal(r.dropped, 2)
  assert.doesNotMatch(r.text, /pg_attver/)
  assert.match(r.text, /SET \(n_distinct=5\);/)
  assert.match(r.text, /^b1$/m)
  assert.throws(
    () =>
      dropAttOption(
        "ALTER TABLE ONLY public.t ALTER COLUMN a SET (n_distinct=5, pg_attver=1);",
        "pg_attver"
      ),
    /다른 꼴로 남았다/
  )
  assert.throws(() => dropAttOption(text, "x;y"), /꼴이 틀렸다/)
})

test("열 옵션 빼기 경로(SQL → psql 한 트랜잭션)로도 복원 · 행 수 같음 — 뺄 줄이 없는 덤프는 0줄", async () => {
  const drillDb = `bk_attopt_${Date.now()}`
  const u = new URL(url)
  u.pathname = `/${drillDb}`
  await sql`drop table if exists bk_items`
  await sql`create table bk_items (id int primary key, "position" int)`
  await sql`insert into bk_items values (1, 1), (2, 2), (3, 3)`
  await sql.unsafe(`create database "${drillDb}"`)
  try {
    const b = await backup(url, path.join(dir, "a.dump"), { schema: "public" })
    const r = await restoreDrill(url, b.file, u.toString(), {
      dropAttOption: "pg_attver",
    })
    assert.deepEqual(r.mismatched, [])
    assert.equal(r.restored.bk_items, 3)
    assert.equal(r.dropped, 0)
  } finally {
    await sql.unsafe(`drop database if exists "${drillDb}" with (force)`)
    await sql`drop table if exists bk_items`
  }
})

test("BACKUP_SCHEMA — 없으면 전체 · 꼴이 틀리면 멈춘다", () => {
  assert.equal(schemaOf({}), undefined)
  assert.equal(schemaOf({ BACKUP_SCHEMA: "public" }), "public")
  assert.throws(() => schemaOf({ BACKUP_SCHEMA: "x;drop" }), /꼴이 틀렸다/)
  assert.throws(() => schemaOf({ BACKUP_SCHEMA: "Public" }), /꼴이 틀렸다/)
})

test("덤프 올리기 — GCS 단순 올리기(덮어쓰지 않음 ifGenerationMatch=0) · 실행 계정 토큰 · 파일 바이트 그대로 · 실패면 던진다", async () => {
  const file = path.join(dir, "u.dump")
  await writeFile(file, Buffer.from([1, 2, 3, 250]))
  const seen: { url: string; init: RequestInit }[] = []
  let status = 200
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return new Response("{}", { status })
  }) as typeof fetch
  const r = await uploadDump(file, "dumps-b", "app/app-1.dump", {
    fetch: f,
    token: async () => "tok",
  })
  assert.equal(r.object, "app/app-1.dump")
  assert.equal(
    seen[0]!.url,
    "https://storage.googleapis.com/upload/storage/v1/b/dumps-b/o?uploadType=media&ifGenerationMatch=0&name=app%2Fapp-1.dump"
  )
  assert.equal(seen[0]!.init.method, "POST")
  assert.equal(
    (seen[0]!.init.headers as Record<string, string>).authorization,
    "Bearer tok"
  )
  assert.deepEqual(
    [...new Uint8Array(seen[0]!.init.body as Buffer)],
    [1, 2, 3, 250]
  )
  status = 412
  await assert.rejects(
    uploadDump(file, "dumps-b", "app/app-1.dump", {
      fetch: f,
      token: async () => "tok",
    }),
    /덤프 올리기 실패 412/
  )
})

test("이미지 대조 — 키마다 small · large HEAD · 200이 아니면 없는 파일", async () => {
  const asked: string[] = []
  const f = (async (url: string, init: RequestInit) => {
    asked.push(`${init.method} ${url}`)
    return new Response(null, { status: url.includes("i_gone") ? 404 : 200 })
  }) as typeof fetch
  const missing = await headImages(
    ["i_here", "i_gone"],
    "https://img.example/b/",
    f
  )
  assert.deepEqual(missing, ["i_gone/large", "i_gone/small"])
  assert.equal(asked.length, 4)
  assert.ok(asked.includes("HEAD https://img.example/b/p/i_here/small.jpg"))
})

test("복구 실연 + 이미지 대조 — 복원한 DB의 사진 키 수가 원본과 같다 · 모두 있으면 없는 파일 0 · 하나가 없으면 잡는다", async () => {
  await seed(sql, Date.now())
  const [{ n } = { n: 0 }] = await sql<{ n: number }[]>`
    select count(*)::int as n from product_images`
  assert.ok(n > 0, "시드에 사진이 있다")
  const b = await backup(url, path.join(dir, "img.dump"))
  const ok = await restoreDrill(url, b.file, undefined, {
    imageBase: "https://img.example/b",
    fetch: (async () => new Response(null, { status: 200 })) as typeof fetch,
  })
  assert.deepEqual(ok.images, { keys: n, missing: [], known: [] })
  const keys = await sql<{ key: string }[]>`
    select key from product_images order by key`
  const hasFile = (k: string) =>
    existsSync(new URL(objectName(k, "small"), SEED_IMAGES))
  const first = keys.find((k) => hasFile(k.key))
  const blank = keys.find((k) => !hasFile(k.key))
  assert.ok(blank, "시드에 파일 없는 키가 있다(「불러오기 실패」 상태)")
  const gone = await restoreDrill(url, b.file, undefined, {
    imageBase: "https://img.example/b",
    fetch: (async (u: string) =>
      new Response(null, {
        status: u.includes(first!.key) ? 404 : 200,
      })) as typeof fetch,
  })
  assert.deepEqual(gone.images?.missing, [
    `${first!.key}/large`,
    `${first!.key}/small`,
  ])
  // 시드가 일부러 비운 키는 실패가 아니다 — 따로 센다 · 시드 파일이 있는 키가 없으면 그대로 실패
  const known = await restoreDrill(url, b.file, undefined, {
    imageBase: "https://img.example/b",
    fetch: (async (u: string) =>
      new Response(null, {
        status: u.includes(blank.key) ? 404 : 200,
      })) as typeof fetch,
  })
  assert.deepEqual(known.images?.missing, [])
  assert.deepEqual(known.images?.known, [
    `${blank.key}/large`,
    `${blank.key}/small`,
  ])
})

test("덤프 받기 — gs://버킷/이름 → alt=media · 토큰 · 바이트 그대로 · 실패 · 꼴 틀림은 던진다", async () => {
  const seen: string[] = []
  let status = 200
  const f = (async (u: string, init: RequestInit) => {
    seen.push(`${u} ${(init.headers as Record<string, string>).authorization}`)
    return new Response(new Uint8Array([9, 8, 7]), { status })
  }) as typeof fetch
  const file = path.join(dir, "d.dump")
  await downloadDump("gs://dumps-b/app/app-1.dump", file, {
    fetch: f,
    token: async () => "tok",
  })
  assert.deepEqual([...(await readFile(file))], [9, 8, 7])
  assert.equal(
    seen[0],
    "https://storage.googleapis.com/storage/v1/b/dumps-b/o/app%2Fapp-1.dump?alt=media Bearer tok"
  )
  status = 404
  await assert.rejects(
    downloadDump("gs://b/x", file, { fetch: f, token: async () => "t" }),
    /덤프 받기 실패 404/
  )
  await assert.rejects(
    downloadDump("/local/x", file, { fetch: f }),
    /gs:\/\/버킷/
  )
})

test("실연 DB 주소 — RESTORE_DRILL_DB면 원본 주소의 DB 이름만 바꾼다(계정 · 비밀번호 · 쿼리 그대로) · 원본과 같으면 · 꼴이 틀리면 멈춘다", () => {
  const src = "postgres://r:pw@10.0.0.3:5432/b2b_stg?sslmode=require"
  assert.equal(
    drillUrlOf(src, { RESTORE_DRILL_DB: "b2b_stg_drill" }),
    "postgres://r:pw@10.0.0.3:5432/b2b_stg_drill?sslmode=require"
  )
  assert.equal(
    drillUrlOf(src, { RESTORE_DRILL_URL: "postgres://x/y" }),
    "postgres://x/y"
  )
  assert.equal(drillUrlOf(src, {}), undefined)
  assert.throws(
    () => drillUrlOf(src, { RESTORE_DRILL_DB: "b2b_stg" }),
    /원본을 지운다/
  )
  assert.throws(
    () => drillUrlOf(src, { RESTORE_DRILL_DB: "x;y" }),
    /꼴이 틀렸다/
  )
})
