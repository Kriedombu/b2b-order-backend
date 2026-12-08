// Supabase 노출 점검 — public 표가 데이터 API(PostgREST · GraphQL)로 열려 있는가. 원고 「데이터 접근 권한 · 비밀 값 노출 같은 기본 보안 설정 점검」의 Supabase 몫
// 읽기만 한다: DB는 읽기 전용 트랜잭션에서 카탈로그만 · HTTP는 GET(GraphQL은 스키마 조회 POST 하나). 행 내용은 찍지 않는다(상태 · 줄 수 · 오류 문구만)
// 판정 근거(supabase.com/docs/guides/api/securing-your-api): 「Tables and views exposed through the Data API without RLS can be accessed by any role with matching grants」
//   · 2026-05-30부터 새 프로젝트는 public 표를 자동으로 열지 않는다(changelog 45329) — 권한(grant)과 RLS를 둘 다 본다
// 사용: DATABASE_URL=<세션 풀러 · 직접 연결> [SUPABASE_URL=https://<ref>.supabase.co SUPABASE_ANON_KEY=<publishable · anon 키>] node scripts/check-supabase-exposure.ts
//   열린 표가 하나라도 있으면 exit 1
import postgres from "postgres"

const PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const

export type TableRow = {
  table: string
  kind: string
  rls: boolean
  anon: string[]
  authenticated: string[]
}
export type Probe = { status: number; rows?: number; note?: string }
export type Verdict = { level: "open" | "rls" | "closed"; text: string }

/** 표 하나의 판정 — anon이 실제로 줄을 읽었거나(HTTP), anon 권한이 있는데 RLS가 꺼져 있으면 열림 */
export function verdict(t: TableRow, p?: Probe): Verdict {
  const writes = t.anon.filter((x) => x !== "SELECT")
  if (p?.status === 200 && (p.rows ?? 0) > 0)
    return { level: "open", text: `열림 — anon 키로 ${p.rows}줄 읽힘` }
  if (t.anon.length && !t.rls)
    return {
      level: "open",
      text: `열림 — anon 권한 ${t.anon.join("·")} · RLS 꺼짐${writes.length ? " · 쓰기 권한 포함" : ""}`,
    }
  if (t.anon.length)
    return {
      level: "rls",
      text: `권한 있음 · RLS 켜짐(정책이 없으면 0줄) — ${t.anon.join("·")}`,
    }
  return { level: "closed", text: "닫힘 — anon 권한 없음" }
}

/** HTTP 하나 — 키는 apikey 머리글에만(publishable 키는 JWT가 아니다). 행 내용은 남기지 않는다 */
async function probe(
  url: string,
  key: string | null,
  init: RequestInit = {},
  count: (body: unknown) => number | undefined = (b) =>
    Array.isArray(b) ? b.length : undefined
): Promise<Probe> {
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        ...(key ? { apikey: key } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
    if (res.ok) return { status: res.status, rows: count(body) }
    const b = (body ?? {}) as Record<string, unknown>
    const note = String(b.message ?? b.msg ?? b.error ?? text)
      .replace(/\s+/g, " ")
      .slice(0, 120)
    return { status: res.status, note }
  } catch (e) {
    return { status: 0, note: (e as Error).name }
  }
}

const show = (p: Probe) =>
  `${p.status}${p.rows !== undefined ? ` · ${p.rows}` : ""}${p.note ? ` · ${p.note}` : ""}`

if (import.meta.main) {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL이 없다")
  const sql = postgres(url, { onnotice: () => {}, max: 1 })
  const cat = await sql
    .begin("read only", async (tx) => {
      const [{ v } = { v: "" }] = await tx<
        { v: string }[]
      >`select current_setting('server_version') as v`
      const roles = (
        await tx<{ r: string }[]>`
          select rolname as r from pg_roles where rolname in ('anon', 'authenticated', 'authenticator') order by 1`
      ).map((x) => x.r)
      const has = (role: string) => roles.includes(role)
      const rows = await tx<
        { table: string; kind: string; rls: boolean; oid: number }[]
      >`
        select c.relname as table, c.relkind::text as kind, c.relrowsecurity as rls, c.oid::int as oid
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
        order by 1`
      const privs = async (role: string, oid: number) => {
        if (!has(role)) return []
        const out: string[] = []
        for (const p of PRIVS) {
          const [r] = await tx<
            { ok: boolean }[]
          >`select has_table_privilege(${role}, ${oid}::oid, ${p}) as ok`
          if (r?.ok) out.push(p)
        }
        return out
      }
      const tables: TableRow[] = []
      for (const r of rows)
        tables.push({
          table: r.table,
          kind: r.kind,
          rls: r.rls,
          anon: await privs("anon", r.oid),
          authenticated: await privs("authenticated", r.oid),
        })
      const defaults = (
        await tx<{ line: string }[]>`
          select pg_get_userbyid(d.defaclrole) || ' ' || d.defaclobjtype::text || ' ' || d.defaclacl::text as line
          from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
          where n.nspname = 'public' order by 1`
      ).map((x) => x.line)
      const extensions = (
        await tx<{ e: string }[]>`
          select extname || ' ' || extversion as e from pg_extension order by 1`
      ).map((x) => x.e)
      return { version: v, roles, tables, defaults, extensions }
    })
    .finally(() => sql.end())

  console.log(`서버 판 ${cat.version}`)
  console.log(`역할 ${cat.roles.join(" · ") || "(Supabase 역할 없음)"}`)
  console.log(`확장 ${cat.extensions.join(" · ")}`)
  console.log(`public 기본 권한(새로 만드는 것)`)
  for (const d of cat.defaults) console.log(`  ${d}`)
  if (!cat.defaults.length) console.log("  (없음)")

  const base = process.env.SUPABASE_URL?.replace(/\/+$/, "")
  const key = process.env.SUPABASE_ANON_KEY || null
  const http = new Map<string, Probe>()
  if (base && key) {
    console.log("데이터 API")
    console.log(
      `  키 없이 GET /rest/v1/ → ${show(await probe(`${base}/rest/v1/`, null))}`
    )
    console.log(
      `  anon GET /rest/v1/(목록) → ${show(
        await probe(`${base}/rest/v1/`, key, {}, (b) =>
          b && typeof b === "object" && "paths" in b
            ? Object.keys((b as { paths: object }).paths).length
            : undefined
        )
      )}`
    )
    console.log(
      `  anon POST /graphql/v1(스키마 조회) → ${show(
        await probe(
          `${base}/graphql/v1`,
          key,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              query: "{ __schema { queryType { fields { name } } } }",
            }),
          },
          (b) =>
            (
              b as {
                data?: { __schema?: { queryType?: { fields?: unknown[] } } }
              }
            )?.data?.__schema?.queryType?.fields?.length
        )
      )}`
    )
    for (const t of cat.tables)
      http.set(
        t.table,
        await probe(
          `${base}/rest/v1/${encodeURIComponent(t.table)}?select=*&limit=1`,
          key
        )
      )
  } else
    console.log("데이터 API — SUPABASE_URL · SUPABASE_ANON_KEY가 없어 건너뜀")

  console.log(`public 표 ${cat.tables.length}개`)
  let open = 0
  for (const t of cat.tables) {
    const p = http.get(t.table)
    const v = verdict(t, p)
    if (v.level === "open") open++
    console.log(
      `  ${v.level === "open" ? "✖" : v.level === "rls" ? "△" : "✔"} ${t.table}${t.kind === "r" ? "" : `(${t.kind})`} · RLS ${t.rls ? "켜짐" : "꺼짐"} · authenticated ${t.authenticated.join("·") || "없음"}${p ? ` · anon GET ${show(p)}` : ""} — ${v.text}`
    )
  }
  const rlsOff = cat.tables.filter((t) => !t.rls).length
  console.log(
    `${open ? "✖" : "✔"} 노출 점검 — 열린 표 ${open}개 · RLS 꺼진 표 ${rlsOff}/${cat.tables.length}`
  )
  if (open) process.exitCode = 1
}
