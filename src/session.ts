// 세션 — 쿠키 `session`(계약 securitySchemes.session · 값의 모양은 계약 밖)의 값은 무작위 토큰이고, 표 sessions에는 그 sha256만 둔다.
// 토큰은 로그인(시험 로그인 포함)만 만든다 — 계정 id를 손으로 넣은 쿠키는 손님이다(사용자 웹 판정 표 「계정 id를 손으로 넣은 쿠키 → 손님 401」).
// 쿠키: HttpOnly · SameSite=Lax · 30일 · https면 Secure — 프록시(사용자 웹 Next) 뒤면 X-Forwarded-Proto로 본다(사용자 웹 목 lib/mock/http.ts sessionCookieHeader와 같다)
// 만료는 실제 시각으로 잰다(시험 시계와 상관없이 — 시계를 옮기는 시험이 로그인을 끊지 않게)
import { createHash, randomBytes } from "node:crypto"

import type { ISql, Sql } from "postgres"

export const SESSION_COOKIE = "session"
const MAX_AGE = 2_592_000 // 30일(초)

const hashOf = (token: string) =>
  createHash("sha256").update(token).digest("hex")

/** 새 세션 — 쿠키에 실을 토큰을 돌려준다 */
export async function openSession(
  sql: Sql,
  accountId: string
): Promise<string> {
  const token = randomBytes(32).toString("base64url")
  await sql`
    insert into sessions (token_hash, account_id, expires_at)
    values (${hashOf(token)}, ${accountId}, now() + make_interval(secs => ${MAX_AGE}))`
  return token
}

/** 쿠키 값 → 계정 id. 없거나 모르는 토큰 · 만료면 null(탈퇴 계정은 부르는 쪽이 거른다) */
export async function sessionAccountId(
  sql: ISql,
  token: string | undefined
): Promise<string | null> {
  if (!token) return null
  const [row] = await sql<{ account_id: string }[]>`
    select account_id from sessions where token_hash = ${hashOf(token)} and expires_at > now()`
  return row?.account_id ?? null
}

/** 이 세션의 「최근 확인」이 끝나는 때(ms — 계약 1.9.0 비밀번호 다시 확인). 확인하지 않았거나 모르는 · 만료된 토큰이면 null(지났는지는 부르는 쪽이 「지금」과 잰다) */
export async function sessionReauthUntil(
  db: ISql,
  token: string | undefined
): Promise<number | null> {
  if (!token) return null
  const [row] = await db<{ until: string | null }[]>`
    select reauth_until_ms::text as until from sessions where token_hash = ${hashOf(token)} and expires_at > now()`
  return row?.until == null ? null : Number(row.until)
}

/** 이 세션에 「최근 확인」을 남긴다(끝나는 때 ms) */
export async function setSessionReauth(
  db: ISql,
  token: string,
  untilMs: number
) {
  await db`update sessions set reauth_until_ms = ${untilMs} where token_hash = ${hashOf(token)}`
}

/** 그 계정의 세션을 모두 지운다(비밀번호 재설정 · 탈퇴) */
export async function dropSessions(db: ISql, accountId: string) {
  await db`delete from sessions where account_id = ${accountId}`
}

/** 그 계정의 다른 세션을 지운다 — 지금 쿠키의 세션만 남긴다(비밀번호 변경 · 합본 R21 · 정책 ① 2026-11-10) */
export async function dropOtherSessions(
  db: ISql,
  accountId: string,
  keepToken: string
) {
  await db`delete from sessions where account_id = ${accountId} and token_hash <> ${hashOf(keepToken)}`
}

export async function closeSession(sql: Sql, token: string | undefined) {
  if (token) await sql`delete from sessions where token_hash = ${hashOf(token)}`
}

/** Set-Cookie 값 — token이 null이면 지우는 쿠키 */
export function sessionCookieHeader(
  req: Request,
  token: string | null
): string {
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim()
  const https = new URL(req.url).protocol === "https:" || proto === "https"
  return [
    `${SESSION_COOKIE}=${token ? encodeURIComponent(token) : ""}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${token ? MAX_AGE : 0}`,
    ...(https ? ["Secure"] : []),
  ].join("; ")
}
