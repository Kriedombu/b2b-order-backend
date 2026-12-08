// DB 준비(W7 — Cloud SQL 인스턴스 하나에 운영 · 스테이징 DB를 따로 · D2 나) — 관리 계정(postgres)으로 한 번 돌린다(Cloud Run Job · deploy/30-sql.sh). 다시 돌려도 같은 결과
// 환경마다: 앱 역할(LOGIN · 그 DB의 주인) · DB · 복구 실연용 빈 DB(<DB>_drill — 같은 주인). PUBLIC의 CONNECT를 거둬 다른 환경의 역할은 그 DB에 붙지 못한다.
// 역할은 SQL로 만든다 — gcloud · 콘솔로 만든 계정은 cloudsqlsuperuser 구성원(CREATEROLE · CREATEDB)이 된다(docs.cloud.google.com/sql/docs/postgres/users — 2026-10-26 갱신본 · 2026-10-29 확인)
// 환경마다 앱이 쓰는 DATABASE_URL(Secret Manager — 백엔드와 같은 비밀)에서 역할 · 비밀번호 · DB 이름을 읽는다 — 비밀이 한 곳. 글 · 로그에 넣지 않는다
// 사용: ADMIN_DATABASE_URL=… DB_SETUP='["STG_DATABASE_URL","PROD_DATABASE_URL"]'(그 이름의 환경 변수에 주소) node scripts/db-setup.ts [--drop-drill]
import postgres from "postgres"

export type Target = { db: string; role: string; password: string }

const NAME = /^[a-z][a-z0-9_]{1,40}$/

/** DB_SETUP(환경 변수 이름 목록) → 그 주소들의 역할 · 비밀번호 · DB. 값은 오류 글에 넣지 않는다 */
export function parseTargets(
  raw: string | undefined,
  env: NodeJS.ProcessEnv
): Target[] {
  const names = JSON.parse(raw ?? "[]") as string[]
  if (!Array.isArray(names) || !names.length)
    throw new Error('DB_SETUP이 비었다 — ["STG_DATABASE_URL", …]')
  return names.map((name) => {
    if (!/^[A-Z_]+$/.test(name))
      throw new Error(`DB_SETUP 이름이 틀렸다: ${name}`)
    let u: URL
    try {
      u = new URL(env[name] ?? "")
    } catch {
      throw new Error(`${name}이 없거나 주소가 아니다`)
    }
    const t = {
      db: u.pathname.slice(1),
      role: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    }
    if (!NAME.test(t.db) || !NAME.test(t.role))
      throw new Error(`${name}의 역할 · DB 이름 꼴이 틀렸다(소문자 · 숫자 · _)`)
    if (t.password.length < 32)
      throw new Error(`${name}의 비밀번호가 32자보다 짧다`)
    return t
  })
}

/** 이름은 위 꼴만 받으므로 따옴표로 감싸 그대로 넣는다 · 비밀번호는 글로 만들지 않고 format('%L')로 서버에서 붙인다 */
export async function setup(
  admin: postgres.Sql,
  targets: Target[],
  opts: { dropDrill?: boolean } = {}
): Promise<string[]> {
  const done: string[] = []
  for (const t of targets) {
    const [has] = await admin<{ n: number }[]>`
      select count(*)::int as n from pg_roles where rolname = ${t.role}`
    // 비밀번호는 매개변수 — 서버의 format이 글자를 따옴표로 감싼다(명령 글 · 로그에 값이 실리지 않게 do 블록 안에서)
    await admin`select set_config('b2b.pw', ${t.password}, false)`
    await admin.unsafe(
      has!.n
        ? `do $$ begin execute format('alter role "${t.role}" with login password %L', current_setting('b2b.pw')); end $$`
        : `do $$ begin execute format('create role "${t.role}" with login password %L', current_setting('b2b.pw')); end $$`
    )
    await admin`select set_config('b2b.pw', '', false)`
    // Cloud SQL의 관리 계정은 진짜 superuser가 아니다 — 주인을 넘기려면 그 역할의 구성원이어야 한다
    await admin.unsafe(`grant "${t.role}" to current_user`)
    for (const db of [t.db, `${t.db}_drill`]) {
      if (opts.dropDrill && db.endsWith("_drill")) {
        await admin.unsafe(`drop database if exists "${db}" with (force)`)
        done.push(`지움 ${db}`)
        continue
      }
      const [d] = await admin<{ n: number }[]>`
        select count(*)::int as n from pg_database where datname = ${db}`
      if (!d!.n) await admin.unsafe(`create database "${db}" owner "${t.role}"`)
      else await admin.unsafe(`alter database "${db}" owner to "${t.role}"`)
      await admin.unsafe(
        `revoke connect, temporary on database "${db}" from public`
      )
      await admin.unsafe(`grant connect on database "${db}" to "${t.role}"`)
      done.push(`${db} — 주인 ${t.role} · PUBLIC 접속 거둠`)
    }
  }
  return done
}

if (import.meta.main) {
  const url = process.env.ADMIN_DATABASE_URL
  if (!url) throw new Error("ADMIN_DATABASE_URL이 없다(관리 계정 postgres)")
  const targets = parseTargets(process.env.DB_SETUP, process.env)
  const admin = postgres(url, { onnotice: () => {}, max: 1 })
  try {
    for (const line of await setup(admin, targets, {
      dropDrill: process.argv.includes("--drop-drill"),
    }))
      console.log(`✔ ${line}`)
  } finally {
    await admin.end()
  }
}
