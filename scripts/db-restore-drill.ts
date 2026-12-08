// 복구 실연 — 덤프를 빈 임시 DB에 실제로 복원하고, 원본(DATABASE_URL)과 테이블마다 행 수를 대조한다. 걸린 시간을 적는다(RTO 근거).
// 명령만 적고 끝내지 않는다 — 복원이 되는지는 복원해 봐야 안다. 임시 DB는 끝나면 지운다
//   기본: 원본과 같은 서버에 restore_drill_<시각> DB를 만들었다 지운다(계정에 CREATE DATABASE 권한이 있어야 한다)
//   RESTORE_DRILL_DB: 같은 계정 · 같은 서버의 다른 DB 이름(배포 — scripts/db-setup.ts가 만든 <DB>_drill) — RESTORE_DRILL_URL을 원본 주소에서 DB 이름만 바꿔 만든다(비밀을 하나 더 두지 않게)
//   RESTORE_DRILL_URL: 그 권한이 없는 배포처면 미리 만든 빈 DB 주소 — 만들고 지우지 않고, 안의 public 테이블만 지운다
//   RESTORE_DROP_ATTOPTION: 대상 PostgreSQL이 모르는 열 옵션 이름(Supabase → 일반 PostgreSQL은 pg_attver) — 덤프를 SQL로 풀어 그 줄만 빼고 psql로 복원한다(dropAttOption)
// 원본이 덤프 뒤에 바뀌었으면 행 수가 다르게 나온다 — 실연은 덤프 직후에 하거나, 다름을 「그사이 바뀐 행」으로 읽는다
// DRILL_IMAGE_BASE(사진 공개 주소 앞부분 — 배포는 https://storage.googleapis.com/<사진 버킷>)가 있으면 「이미지 대조」도 한다: 복원한 DB의 사진 키마다 두 크기를 HEAD →
//   없는 파일이 있으면 실패(이미지 검토 §5-9 — 덤프가 사진 삭제 유예 8일보다 오래되면 이미 지운 파일을 가리킨다)
// 덤프가 gs://<버킷>/<이름>이면 먼저 받아 온다(Cloud Run Job — 실행 계정 신원 · scripts/db-backup.ts가 올린 곳)
// 사용: pnpm db:restore-drill <덤프 파일 | gs://버킷/이름> — 다른 테이블이 있거나 없는 사진 파일이 있으면 exit 1
import postgres, { type Sql } from "postgres"

import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { SEED_IMAGES } from "../src/seed.ts"
import { IMAGE_SIZES, metadataToken, objectName } from "../src/storage.ts"
import { pgTool } from "./lib-pg-tools.ts"

type Counts = Record<string, number>

async function counts(sql: Sql): Promise<Counts> {
  const tables = await sql<{ t: string }[]>`
    select table_name as t from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`
  const out: Counts = {}
  for (const { t } of tables) {
    const [row] = await sql.unsafe<{ n: number }[]>(
      `select count(*)::int as n from "${t.replaceAll('"', '""')}"`
    )
    out[t] = row?.n ?? 0
  }
  return out
}

/** 실연 DB 주소 — RESTORE_DRILL_URL 그대로, 또는 원본 주소의 DB 이름만 RESTORE_DRILL_DB로 바꿈. 없으면 undefined(임시 DB를 만들었다 지운다) */
export function drillUrlOf(
  url: string,
  env: NodeJS.ProcessEnv
): string | undefined {
  if (env.RESTORE_DRILL_URL) return env.RESTORE_DRILL_URL
  const db = env.RESTORE_DRILL_DB
  if (!db) return undefined
  if (!/^[a-z][a-z0-9_]{1,60}$/.test(db))
    throw new Error(`RESTORE_DRILL_DB 꼴이 틀렸다: ${db}`)
  const u = new URL(url)
  if (u.pathname.slice(1) === db)
    throw new Error("RESTORE_DRILL_DB가 원본 DB와 같다 — 원본을 지운다")
  u.pathname = `/${db}`
  return u.toString()
}

/** gs://버킷/이름 → 로컬 파일(JSON API alt=media) */
export async function downloadDump(
  gs: string,
  file: string,
  opts: { fetch?: typeof fetch; token?: () => Promise<string> } = {}
): Promise<void> {
  const m = /^gs:\/\/([^/]+)\/(.+)$/.exec(gs)
  if (!m) throw new Error(`gs://버킷/이름 꼴이 아니다: ${gs}`)
  const f = opts.fetch ?? fetch
  const token = opts.token ?? metadataToken(f)
  const res = await f(
    `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(m[1]!)}/o/${encodeURIComponent(m[2]!)}?alt=media`,
    { headers: { authorization: `Bearer ${await token()}` } }
  )
  if (!res.ok) throw new Error(`덤프 받기 실패 ${res.status}`)
  await writeFile(file, new Uint8Array(await res.arrayBuffer()))
}

/** 시드 폴더에 이 키의 그림이 있는가 — 없으면 시드가 일부러 줄만 넣은 키 */
const seedHasFile = (key: string) =>
  IMAGE_SIZES.every((size) =>
    existsSync(new URL(objectName(key, size), SEED_IMAGES))
  )

/** 사진 키마다 두 크기를 HEAD — 없는(200이 아닌) 파일 목록 <키>/<크기>. 한 번에 여덟씩 */
export async function headImages(
  keys: string[],
  base: string,
  f: typeof fetch = fetch
): Promise<string[]> {
  const targets = keys.flatMap((k) => IMAGE_SIZES.map((s) => [k, s] as const))
  const missing: string[] = []
  for (let i = 0; i < targets.length; i += 8)
    await Promise.all(
      targets.slice(i, i + 8).map(async ([k, s]) => {
        const res = await f(`${base.replace(/\/+$/, "")}/${objectName(k, s)}`, {
          method: "HEAD",
        })
        if (res.status !== 200) missing.push(`${k}/${s}`)
      })
    )
  return missing.sort()
}

/** 복원 SQL에서 열 옵션 하나(`ALTER TABLE ONLY … ALTER COLUMN … SET (<옵션>=<숫자>);` 줄)를 뺀다.
 *  Supabase 클라우드(PG 17.12 · 2026-11-20 실측)는 모든 열에 `pg_attver=<숫자>`를 달아 덤프에 싣는데 일반 PostgreSQL은 이 옵션을 모른다(「unrecognized parameter」).
 *  pg_dump 17.11 · 18.6 둘 다 같은 줄을 내므로 서버 쪽 것이다. 다른 옵션과 섞였거나 꼴이 다른 줄이 남으면 멈춘다 — 모르는 것을 조용히 바꾸지 않는다 */
export function dropAttOption(
  sqlText: string,
  option: string
): { text: string; dropped: number } {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(option))
    throw new Error(`RESTORE_DROP_ATTOPTION 꼴이 틀렸다: ${option}`)
  const ident = String.raw`(?:[a-z_][a-z0-9_$]*|"(?:[^"]|"")+")`
  const exact = new RegExp(
    String.raw`^ALTER TABLE ONLY ${ident}\.${ident} ALTER COLUMN ${ident} SET \(${option}=[0-9]+\);$`
  )
  let dropped = 0
  const kept = sqlText.split("\n").filter((l) => {
    if (!exact.test(l)) return true
    dropped++
    return false
  })
  const left = kept.filter(
    (l) => l.startsWith("ALTER TABLE") && l.includes(`${option}=`)
  )
  if (left.length)
    throw new Error(
      `${option}이 다른 꼴로 남았다(${left.length}줄) — 첫 줄: ${left[0]!.slice(0, 160)}`
    )
  return { text: kept.join("\n"), dropped }
}

/** 덤프가 public 스키마를 스스로 만드는가 — 스키마 하나만 뜬 덤프(pg_dump --schema=public · BACKUP_SCHEMA)는 `CREATE SCHEMA public`을 담는다.
 *  DB 전체 덤프는 public을 이미 있는 것으로 보고 만들지 않는다. 목차(pg_restore --list)의 「SCHEMA - public」 줄로 가린다 */
export async function dumpCreatesPublic(dump: string): Promise<boolean> {
  const dir = await mkdtemp(path.join(tmpdir(), "drill-list-"))
  try {
    const list = path.join(dir, "toc.txt")
    await pgTool("pg_restore", ["--list"], null, {
      stdinFile: dump,
      stdoutFile: list,
    })
    return / SCHEMA - public( |$)/m.test(await readFile(list, "utf8"))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function restoreDrill(
  url: string,
  dump: string,
  drillUrl?: string,
  opts: {
    imageBase?: string
    fetch?: typeof fetch
    /** 복원 전에 뺄 열 옵션(RESTORE_DROP_ATTOPTION — Supabase는 pg_attver) */
    dropAttOption?: string
  } = {}
): Promise<{
  ms: number
  source: Counts
  restored: Counts
  mismatched: string[]
  /** dropAttOption으로 뺀 줄 수 */
  dropped: number
  /** 이미지 대조(imageBase가 있을 때) — 키 수 · 없는 파일 · 시드가 일부러 파일 없이 넣어 없는 파일(사고 아님) */
  images?: { keys: number; missing: string[]; known: string[] }
}> {
  const started = Date.now()
  const admin = postgres(url, { onnotice: () => {}, max: 1 })
  const temp = `restore_drill_${Date.now()}`
  let target = drillUrl
  let dropped = 0
  try {
    const createsPublic = await dumpCreatesPublic(dump)
    if (!target) {
      await admin.unsafe(`create database "${temp}"`)
      const u = new URL(url)
      u.pathname = `/${temp}`
      target = u.toString()
    }
    // 대상의 public을 비운다 — 덤프가 public을 만들면 비우기만(남겨 두면 「schema "public" already exists」로 멈춘다 · 2026-11-20 시험)
    const t = postgres(target, { onnotice: () => {}, max: 1 })
    try {
      await t.unsafe(
        createsPublic
          ? "drop schema if exists public cascade"
          : "drop schema if exists public cascade; create schema public"
      )
    } finally {
      await t.end()
    }
    if (opts.dropAttOption) {
      // 덤프 → SQL → 그 열 옵션 줄만 뺌 → psql 한 트랜잭션(오류면 멈춤)
      const dir = await mkdtemp(path.join(tmpdir(), "drill-sql-"))
      try {
        const raw = path.join(dir, "restore.sql")
        await pgTool(
          "pg_restore",
          ["--no-owner", "--no-acl", "--file=-"],
          null,
          {
            stdinFile: dump,
            stdoutFile: raw,
          }
        )
        const d = dropAttOption(await readFile(raw, "utf8"), opts.dropAttOption)
        dropped = d.dropped
        await writeFile(raw, d.text)
        await pgTool(
          "psql",
          [
            "-X",
            "-q",
            "-v",
            "ON_ERROR_STOP=1",
            "--single-transaction",
            "-f",
            "-",
          ],
          target,
          { stdinFile: raw }
        )
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    } else
      await pgTool(
        "pg_restore",
        ["--no-owner", "--no-acl", "--exit-on-error"],
        target,
        { stdinFile: dump }
      )
    const restoredSql = postgres(target, { onnotice: () => {}, max: 1 })
    const [source, restored] = await Promise.all([
      counts(admin),
      counts(restoredSql),
    ])
    let images: { keys: number; missing: string[]; known: string[] } | undefined
    if (opts.imageBase) {
      const rows = await restoredSql<
        { key: string; created_by: string }[]
      >`select key, created_by from product_images order by key`
      const all = await headImages(
        rows.map((r) => r.key),
        opts.imageBase,
        opts.fetch
      )
      // 시드가 일부러 파일 없이 넣은 키(사용자 웹 목의 「불러오기 실패」 상태 — src/seed.ts)는 없어도 사고가 아니다 — 따로 센다
      const expected = new Set(
        rows
          .filter((r) => r.created_by === "seed" && !seedHasFile(r.key))
          .map((r) => r.key)
      )
      const isKnown = (m: string) => expected.has(m.split("/")[0]!)
      images = {
        keys: rows.length,
        missing: all.filter((m) => !isKnown(m)),
        known: all.filter(isKnown),
      }
    }
    await restoredSql.end()
    const names = [
      ...new Set([...Object.keys(source), ...Object.keys(restored)]),
    ].sort()
    const mismatched = names.filter((n) => source[n] !== restored[n])
    return {
      ms: Date.now() - started,
      source,
      restored,
      mismatched,
      dropped,
      images,
    }
  } finally {
    if (!drillUrl)
      await admin.unsafe(`drop database if exists "${temp}" with (force)`)
    await admin.end()
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL
  const dump = process.argv[2]
  if (!url || !dump)
    throw new Error("사용: DATABASE_URL=… pnpm db:restore-drill <덤프 파일>")
  let file = dump
  let tmp: string | null = null
  if (dump.startsWith("gs://")) {
    tmp = await mkdtemp(path.join(tmpdir(), "drill-"))
    file = path.join(tmp, path.basename(dump))
    await downloadDump(dump, file)
  }
  const r = await restoreDrill(url, file, drillUrlOf(url, process.env), {
    imageBase: process.env.DRILL_IMAGE_BASE || undefined,
    dropAttOption: process.env.RESTORE_DROP_ATTOPTION || undefined,
  }).finally(() =>
    tmp ? rm(tmp, { recursive: true, force: true }) : undefined
  )
  const rows = Object.keys({ ...r.source, ...r.restored }).sort()
  if (process.env.RESTORE_DROP_ATTOPTION)
    console.log(
      `  열 옵션 ${process.env.RESTORE_DROP_ATTOPTION} 줄 ${r.dropped}개를 빼고 복원(psql 한 트랜잭션)`
    )
  for (const t of rows)
    console.log(
      `  ${r.mismatched.includes(t) ? "✖" : "✔"} ${t}: 원본 ${r.source[t] ?? "없음"} · 복원 ${r.restored[t] ?? "없음"}`
    )
  if (r.images) {
    for (const m of r.images.missing) console.error(`  ✖ 사진 파일 없음 ${m}`)
    if (r.images.missing.length) process.exitCode = 1
    console.log(
      `${r.images.missing.length ? "✖" : "✔"} 이미지 대조 — 키 ${r.images.keys}개 · 없는 파일 ${r.images.missing.length} · 시드가 일부러 비운 파일 ${r.images.known.length}`
    )
  }
  if (r.mismatched.length) {
    console.error(
      `✖ 복구 실연 — 행 수가 다른 테이블 ${r.mismatched.length}개 · ${r.ms}ms`
    )
    process.exitCode = 1
  } else
    console.log(
      `✔ 복구 실연 — 테이블 ${rows.length}개 행 수 같음 · ${r.ms}ms(복원 · 대조까지)`
    )
}
