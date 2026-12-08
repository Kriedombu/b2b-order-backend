// 어드민 플랫폼 연산 — 로그인 · 로그아웃 · 지금 사람 · 내 계정(이름 · 비밀번호) · 관리자 계정(찾기 · 상세 · 초대 · 역할 · 비활성화) · 감사 기록 · 어드민 시험 약속
// 어드민 레포의 목(lib/mock/session.ts · admins.ts)과 같은 판정 · 순서 · 문구. 다른 점:
//   - 세션 · 계정 · 시도 · 감사 기록이 DB에 있다(백엔드가 여럿 떠도 같은 표)
//   - 비밀번호는 scrypt 해시 · 견본 계정(sample)은 검토 모드에서만 로그인된다(어드민 목 「견본 계정은 검토 모드에서만」)
//   - 검토 상태 머리글(x-review-state — 목의 화면 검토 도구)은 검토 모드에서만 흉내(관리자 · 감사 기록 — error · none · long)
//   - 초대 수락(1.3.0 · H-2): 일회용 링크 토큰 — 표 admin_invites(해시만 · 72시간 · 한 번만 · 계정마다 살아 있는 것 하나 — db/migrations/0007)
import { createHash, randomBytes } from "node:crypto"

import type { Sql } from "postgres"

import { nowMs } from "../clock.ts"
import { isDemoAdmin } from "../demo.ts"
import { remembered } from "../idempotency.ts"
import { hashPassword, verifyPassword } from "../password.ts"
import type { FileReply, Reply } from "../reply.ts"
import type { Settings } from "../contract-types.ts"
import { hasText } from "../search.ts"
import type { Db } from "../shop/data.ts"
import { mailLink, sendMail } from "../shop/mail.ts"
import {
  type Actor,
  type AuditRow,
  type Permission,
  type Role,
  ROLE_LABEL,
  badRequest,
  can,
  forbidden,
  invalid,
  isRole,
  keyReused,
  pageOf,
  paging,
  problem,
  record,
  toAudit,
  unauthorized,
} from "./http.ts"
import { AUDIT_ACTIONS } from "../contract-types.ts"
import { EXPORT_ROW_MAX, toCsv } from "./csv.ts"
import { type BizState, failure } from "./biz.ts"
import { adminInviteMail } from "../mail-copy.ts"

export const ADMIN_COOKIE = "admin_session"
/** 검토 상태 long의 견본(어드민 목 lib/mock/admins.ts와 같다) */
const LONG_NAME = "아주긴이름을가진관리자계정의표시이름시험용"
const LONG_EMAIL =
  "a.very.long.administrator.address.for.layout@subsidiary.example.com"
export const MAX_ATTEMPTS = 5
export const LOCK_MS = 5 * 60_000
const REMEMBER_S = 30 * 24 * 3600
const SESSION_MS = 12 * 3600_000
const NAME_MAX = 40
const PASSWORD_MIN = 8
const PASSWORD_MAX = 128
/** 초대 링크가 쓸 수 있는 시간(보낸 때부터 · 한 번만 — 계약 adminInviteStaff · 어드민 W2 판정 「72시간」) */
export const INVITE_HOURS = 72

export type AdminRow = {
  id: string
  name: string
  email: string
  role: Role
  status: "active" | "invited" | "disabled"
  last_login_at: Date | null
  created_at: Date
  password_hash: string | null
  sample: boolean
}
export type Me = AdminRow

const sha = (v: string) => createHash("sha256").update(v).digest("hex")
const iso = (d: Date | null) => (d === null ? null : d.toISOString())

export const toAdmin = (a: AdminRow) => ({
  id: a.id,
  name: a.name,
  email: a.email,
  role: a.role,
  status: a.status,
  lastLoginAt: iso(a.last_login_at),
  createdAt: a.created_at.toISOString(),
})
export const toMe = (a: AdminRow) => ({
  id: a.id,
  name: a.name,
  email: a.email,
  role: a.role,
})
export const actorOf = (a: AdminRow): Actor => ({
  name: a.name,
  email: a.email,
})

async function adminById(
  db: Db,
  id: string,
  lock = false
): Promise<AdminRow | null> {
  const [a] = await db<
    AdminRow[]
  >`select * from admins where id = ${id} ${lock ? db`for update` : db``}`
  return a ?? null
}
async function adminByEmail(db: Db, email: string): Promise<AdminRow | null> {
  const [a] = await db<
    AdminRow[]
  >`select * from admins where lower(email) = ${email.trim().toLowerCase()}`
  return a ?? null
}

// ── 세션 ───────────────────────────────────────────────────

/** 쿠키 값 → 로그인한 사람(없거나 지난 세션 · 비활성 계정이면 null — 그 세션은 지운다) */
export async function sessionAdmin(
  db: Db,
  token: string | undefined
): Promise<AdminRow | null> {
  if (!token) return null
  const [s] = await db<{ admin_id: string; expires_at: Date }[]>`
    select admin_id, expires_at from admin_sessions where token_hash = ${sha(token)}`
  if (!s) return null
  const a = await adminById(db, s.admin_id)
  if (s.expires_at.getTime() < Date.now() || !a || a.status === "disabled") {
    await db`delete from admin_sessions where token_hash = ${sha(token)}`
    return null
  }
  return a
}

// ── 비밀번호 다시 확인 10분(1.11.0 · 사 — 고침 26) ─────────────
const REAUTH_MS = 10 * 60_000

/** 이 세션의 다시 확인 창이 끝나는 때(AdminMe.reauthUntil) — 없거나 지났으면 null · 시각은 시험 시계(nowMs) */
export async function adminReauthUntil(
  db: Db,
  token: string | undefined
): Promise<string | null> {
  if (!token) return null
  const [s] = await db<{ until: string | null }[]>`
    select reauth_until_ms::text as until from admin_sessions where token_hash = ${sha(token)}`
  const until = s?.until == null ? null : Number(s.until)
  return until !== null && (await nowMs(db)) < until
    ? new Date(until).toISOString()
    : null
}

/** 내려받기의 비밀번호 다시 확인 — 통과면 null. password가 맞으면 이 세션에 10분 창을 열고, 없으면 창 안일 때만 통과(아니면 403 REAUTH_REQUIRED) · 틀리면 422 password(창을 열지 않음) */
export async function passReauth(
  db: Db,
  token: string | undefined,
  me: AdminRow,
  password: unknown
): Promise<Reply | null> {
  if (password === undefined)
    return (await adminReauthUntil(db, token))
      ? null
      : problem(
          403,
          "REAUTH_REQUIRED",
          "비밀번호를 다시 확인해 주십시오",
          "확인하면 10분 동안 다시 묻지 않습니다."
        )
  if (typeof password !== "string")
    return badRequest("비밀번호(password)는 글로 보내 주십시오.")
  if (
    me.password_hash === null ||
    !(await verifyPassword(password, me.password_hash))
  )
    return invalid([
      {
        field: "password",
        message:
          "비밀번호가 맞지 않습니다. 지금 로그인한 계정의 비밀번호를 다시 넣어 주십시오.",
      },
    ])
  if (token)
    await db`update admin_sessions set reauth_until_ms = ${(await nowMs(db)) + REAUTH_MS}
      where token_hash = ${sha(token)}`
  return null
}

/** 권한 문 — 세션 → 사람, 아니면 401. need가 있으면 역할이 그 권한을 가져야 한다(아니면 403) */
export async function enter(
  db: Db,
  token: string | undefined,
  need?: Permission
): Promise<
  { me: AdminRow; fail?: undefined } | { me?: undefined; fail: Reply }
> {
  const me = await sessionAdmin(db, token)
  if (!me) return { fail: unauthorized() }
  if (need && !can(me.role, need)) return { fail: forbidden(need) }
  return { me }
}

/** Set-Cookie 값 — token null이면 지우는 쿠키 */
export function adminCookie(
  token: string | null,
  remember: boolean,
  secure: boolean
) {
  const base = `${ADMIN_COOKIE}=${token ?? ""}; Path=/; HttpOnly; SameSite=Lax`
  const age =
    token === null ? "; Max-Age=0" : remember ? `; Max-Age=${REMEMBER_S}` : ""
  return base + age + (secure ? "; Secure" : "")
}

async function startSession(db: Db, a: AdminRow, remember: boolean) {
  const token = randomBytes(24).toString("base64url")
  await db`insert into admin_sessions (token_hash, admin_id, expires_at)
    values (${sha(token)}, ${a.id}, ${new Date(Date.now() + (remember ? REMEMBER_S * 1000 : SESSION_MS))})`
  await db`update admins set last_login_at = ${new Date()},
    status = case when status = 'invited' then 'active' else status end where id = ${a.id}`
  return token
}

/** 그 사람의 세션을 모두 지운다(비활성화 · 비밀번호 바꿈) — keep은 남길 쿠키 */
async function dropSessions(db: Db, adminId: string, keep?: string) {
  await db`delete from admin_sessions where admin_id = ${adminId}
    ${keep ? db`and token_hash <> ${sha(keep)}` : db``}`
}

/** 비밀번호가 맞는가 — 견본 계정은 검토 모드에서만 · 데모 모드에서는 체험 관리자 하나만(src/demo.ts — 비밀번호는 정각 되돌림이 DEMO_PASSWORD로) */
async function passwordOk(
  a: AdminRow | null,
  pw: unknown,
  reviewMode: boolean
) {
  if (!a || a.password_hash === null || typeof pw !== "string") return false
  if (a.sample && !reviewMode && !isDemoAdmin(a.email)) return false
  return verifyPassword(pw, a.password_hash)
}

/** POST /admin/session — 204 + 쿠키 · 401(remaining) · 403 비활성 · 429(retryAfter · Retry-After) · 400. 시도 셈은 아이디 줄을 잠그고 */
export async function createSession(
  sql: Sql,
  body: unknown,
  reviewMode: boolean
): Promise<
  Reply & { token?: string; remember?: boolean; retryAfter?: number }
> {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b.email !== "string" || typeof b.password !== "string")
    return badRequest(
      "아이디(email)와 비밀번호(password)를 글로 보내 주십시오."
    )
  const email = b.email.trim().toLowerCase()
  const password = b.password
  const remember = b.remember === true
  return sql.begin(async (tx) => {
    const now = Date.now()
    await tx`insert into admin_login_attempts (email, fails) values (${email}, 0) on conflict do nothing`
    const [att] = await tx<{ fails: number; locked_until_ms: string }[]>`
      select fails, locked_until_ms::text from admin_login_attempts where email = ${email} for update`
    let fails = att?.fails ?? 0
    const lockedUntil = Number(att?.locked_until_ms ?? 0)
    const account = await adminByEmail(tx, email)
    const failed = (summary: string) =>
      record(
        tx,
        { email, name: account?.name ?? "(알 수 없음)" },
        "session.login_failed",
        null,
        summary
      )
    const locked = (until: number) => {
      const retryAfter = Math.max(1, Math.ceil((until - now) / 1000))
      return {
        ...problem(
          429,
          "TOO_MANY_ATTEMPTS",
          "로그인을 잠시 막았습니다",
          `비밀번호를 ${MAX_ATTEMPTS}번 잘못 입력했습니다. ${Math.ceil(retryAfter / 60)}분 뒤 다시 시도하거나, 비밀번호가 기억나지 않으면 최고 관리자에게 문의해 주십시오.`,
          { retryAfter }
        ),
        retryAfter,
      }
    }
    if (lockedUntil > now) {
      await failed("잠긴 동안 시도함")
      return locked(lockedUntil)
    }
    if (await passwordOk(account, password, reviewMode)) {
      if (account!.status === "disabled") {
        await failed("비활성 계정")
        return problem(
          403,
          "ACCOUNT_DISABLED",
          "사용이 중지된 계정입니다",
          "이 계정은 비활성화되어 로그인할 수 없습니다. 다시 쓰려면 최고 관리자에게 요청하십시오."
        )
      }
      await tx`delete from admin_login_attempts where email = ${email}`
      const token = await startSession(tx, account!, remember)
      await record(tx, actorOf(account!), "session.login", null, "로그인")
      return { status: 204, body: null, token, remember }
    }
    // 잠금이 풀린 뒤 첫 실패는 1번째부터(잠글 때 fails를 0으로 둔다)
    fails += 1
    if (fails >= MAX_ATTEMPTS) {
      const until = now + LOCK_MS
      await tx`update admin_login_attempts set fails = 0, locked_until_ms = ${until} where email = ${email}`
      await failed(`비밀번호가 맞지 않음 — ${MAX_ATTEMPTS}번째, 잠시 잠금`)
      return locked(until)
    }
    await tx`update admin_login_attempts set fails = ${fails}, locked_until_ms = 0 where email = ${email}`
    await failed(account ? "비밀번호가 맞지 않음" : "없는 아이디")
    return problem(
      401,
      "INVALID_CREDENTIALS",
      "아이디 또는 비밀번호가 맞지 않습니다",
      `입력한 값을 확인한 뒤 다시 시도해 주십시오. ${MAX_ATTEMPTS - fails}번 더 틀리면 잠시 로그인할 수 없습니다.`,
      { remaining: MAX_ATTEMPTS - fails }
    )
  })
}

/** DELETE /admin/session — 세션이 없어도 204 */
export async function deleteSession(
  sql: Sql,
  token: string | undefined
): Promise<Reply> {
  const a = await sessionAdmin(sql, token)
  if (a) await record(sql, actorOf(a), "session.logout", null, "로그아웃")
  if (token)
    await sql`delete from admin_sessions where token_hash = ${sha(token)}`
  return { status: 204, body: null }
}

/** 시험 로그인(검토 전용) — 그 이메일(없으면 첫 견본 계정)의 세션 토큰. 없는 이메일 · 비활성 계정이면 null. 감사 기록에 쌓지 않는다 */
export async function reviewLogin(
  sql: Sql,
  email: string | undefined
): Promise<string | null> {
  const a = await adminByEmail(sql, email ?? "admin@example.com")
  return a && a.status !== "disabled" ? startSession(sql, a, false) : null
}

// ── 내 계정 ────────────────────────────────────────────────

/** PATCH /admin/me — 이름 */
export async function updateMe(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("바꿀 이름(name)을 JSON 객체로 보내 주십시오.")
  const raw = (body as Record<string, unknown>).name
  return remembered(
    sql,
    rules,
    `admin-me:${me.id}`,
    key,
    { name: raw },
    async (tx) => {
      const name = typeof raw === "string" ? raw.trim() : ""
      if (!name)
        return invalid([{ field: "name", message: "이름을 입력하십시오." }])
      if (name.length > NAME_MAX)
        return invalid([
          {
            field: "name",
            message: `이름은 ${NAME_MAX}자까지입니다. 줄여 주십시오.`,
          },
        ])
      const cur = (await adminById(tx, me.id, true))!
      if (name !== cur.name) {
        await tx`update admins set name = ${name} where id = ${me.id}`
        await record(
          tx,
          { name, email: cur.email },
          "me.update",
          { type: "admin", id: me.id, label: name },
          `이름을 「${cur.name}」에서 「${name}」로 바꿈`
        )
      }
      return { status: 200, body: toMe({ ...cur, name }) }
    },
    keyReused()
  )
}

/** POST /admin/me/password — 204 · 422(current · next). 이 세션은 남기고 다른 세션은 끝낸다 */
export async function changePassword(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  token: string | undefined,
  body: unknown,
  key: string | null,
  reviewMode: boolean
): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "지금 비밀번호(current)와 새 비밀번호(next)를 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  const d = { current: b.current, next: b.next }
  return remembered(
    sql,
    rules,
    `admin-password:${me.id}`,
    key,
    d,
    async (tx) => {
      const errors: { field: string; message: string }[] = []
      const current = typeof d.current === "string" ? d.current : ""
      const next = typeof d.next === "string" ? d.next : ""
      const cur = (await adminById(tx, me.id, true))!
      if (!current)
        errors.push({
          field: "current",
          message: "지금 비밀번호를 입력하십시오.",
        })
      else if (!(await passwordOk(cur, current, reviewMode)))
        errors.push({
          field: "current",
          message: "지금 비밀번호가 맞지 않습니다. 다시 입력하십시오.",
        })
      if (!next)
        errors.push({ field: "next", message: "새 비밀번호를 입력하십시오." })
      else if (
        next.length < PASSWORD_MIN ||
        !/[A-Za-z가-힣]/.test(next) ||
        !/\d/.test(next)
      )
        errors.push({
          field: "next",
          message: `새 비밀번호는 ${PASSWORD_MIN}자 이상, 글자와 숫자를 함께 넣어 주십시오.`,
        })
      else if (next === current)
        errors.push({
          field: "next",
          message: "지금 비밀번호와 다른 비밀번호를 넣어 주십시오.",
        })
      if (errors.length) return invalid(errors)
      // 바꾼 비밀번호는 견본이 아니다 — 일반 실행에서도 로그인된다
      await tx`update admins set password_hash = ${await hashPassword(next)}, sample = false where id = ${me.id}`
      await dropSessions(tx, me.id, token)
      await record(
        tx,
        actorOf(cur),
        "me.password",
        { type: "admin", id: me.id, label: cur.name },
        "비밀번호를 바꿈(다른 세션 끝냄)"
      )
      return { status: 204, body: null }
    },
    keyReused()
  )
}

// ── 관리자 계정 ────────────────────────────────────────────

const ADMIN_STATUSES = ["active", "invited", "disabled"]
const ADMIN_SORTS = ["name", "-name", "lastLoginAt", "-lastLoginAt"]
const notFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "관리자를 찾을 수 없습니다",
    `${id} 관리자가 없습니다. 주소가 틀렸을 수 있습니다. 목록에서 다시 찾아 주십시오.`
  )

async function recentOf(db: Db, email: string) {
  const rows = await db<AuditRow[]>`
    select * from audit_log where actor_email = ${email} order by at desc, n desc limit 10`
  return rows.map(toAudit)
}
const detailOf = async (db: Db, a: AdminRow) => ({
  ...toAdmin(a),
  recent: await recentOf(db, a.email),
})

export async function listStaff(
  sql: Sql,
  query: {
    q?: string
    role?: string
    status?: string
    sort?: string
    page?: number
    size?: number
  },
  st?: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, role, status, sort = "name" } = query
  if (role !== undefined && !isRole(role))
    return badRequest(`역할(role)은 super_admin · operator 가운데 하나입니다.`)
  if (status !== undefined && !ADMIN_STATUSES.includes(status))
    return badRequest(
      `상태(status)는 ${ADMIN_STATUSES.join(" · ")} 가운데 하나입니다.`
    )
  if (!ADMIN_SORTS.includes(sort))
    return badRequest(
      "정렬(sort)은 name · -name · lastLoginAt · -lastLoginAt 가운데 하나입니다."
    )
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 80)
  let rows = (await sql<AdminRow[]>`select * from admins`).map(toAdmin)
  if (st === "none") rows = []
  if (st === "long")
    rows = rows.map((r, i) =>
      i % 3 === 1 ? { ...r, name: LONG_NAME, email: LONG_EMAIL } : r
    )
  if (q) rows = rows.filter((r) => hasText(q, r.name) || r.email.includes(q))
  if (role) rows = rows.filter((r) => r.role === role)
  if (status) rows = rows.filter((r) => r.status === status)
  const dir = sort.startsWith("-") ? -1 : 1
  rows.sort((a, b) => {
    // 로그인한 적 없음(null)은 방향과 무관하게 맨 뒤
    let c = 0
    if (sort.endsWith("lastLoginAt")) {
      if (a.lastLoginAt === b.lastLoginAt) c = 0
      else if (a.lastLoginAt === null) return 1
      else if (b.lastLoginAt === null) return -1
      else c = Date.parse(a.lastLoginAt) - Date.parse(b.lastLoginAt)
    } else c = a.name.localeCompare(b.name, "ko")
    return c * dir || a.id.localeCompare(b.id)
  })
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getStaff(
  sql: Sql,
  id: string,
  st?: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const a = await adminById(sql, id)
  if (!a) return notFound(id)
  const d = await detailOf(sql, a)
  return {
    status: 200,
    body: st === "long" ? { ...d, name: LONG_NAME, email: LONG_EMAIL } : d,
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** POST /admin/staff — 201 · 400(키 없음) · 409 EMAIL_TAKEN · 422 */
export async function inviteStaff(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null,
  reviewMode: boolean
): Promise<Reply> {
  if (!key)
    return problem(
      400,
      "IDEMPOTENCY_KEY_REQUIRED",
      "요청 키가 없습니다",
      "초대는 Idempotency-Key 머리글이 있어야 합니다. 화면을 새로 고친 뒤 다시 시도해 주십시오."
    )
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("초대할 사람을 JSON 객체로 보내 주십시오.")
  const b = body as Record<string, unknown>
  const d = { name: b.name, email: b.email, role: b.role }
  return remembered(
    sql,
    rules,
    `invite:${me.id}`,
    key,
    d,
    async (tx) => {
      const errors: { field: string; message: string }[] = []
      const name = typeof d.name === "string" ? d.name.trim() : ""
      const email =
        typeof d.email === "string" ? d.email.trim().toLowerCase() : ""
      if (!name) errors.push({ field: "name", message: "이름을 입력하십시오." })
      else if (name.length > NAME_MAX)
        errors.push({
          field: "name",
          message: `이름은 ${NAME_MAX}자까지입니다. 줄여 주십시오.`,
        })
      if (!email)
        errors.push({ field: "email", message: "이메일을 입력하십시오." })
      else if (!EMAIL.test(email))
        errors.push({
          field: "email",
          message: "이메일은 name@example.com 꼴로 입력하십시오.",
        })
      if (!isRole(d.role))
        errors.push({ field: "role", message: "역할을 선택하십시오." })
      if (errors.length) return invalid(errors)
      const taken = () =>
        problem(
          409,
          "EMAIL_TAKEN",
          "이미 등록된 이메일입니다",
          `${email}은 이미 관리자 목록에 있습니다(비활성 계정 포함). 목록에서 그 계정을 찾아 다시 활성화하거나 다른 이메일을 쓰십시오.`
        )
      if (await adminByEmail(tx, email)) return taken()
      const [seq] = await tx<
        { n: string }[]
      >`select nextval('admin_seq')::text as n`
      const id = `U-${1000 + Number(seq!.n)}`
      try {
        await tx.savepoint(
          (
            sp
          ) => sp`insert into admins (id, name, email, role, status, created_at, password_hash, sample)
          values (${id}, ${name}, ${email}, ${d.role as Role}, 'invited', ${new Date()},
            null, ${reviewMode})`
        )
      } catch (error) {
        if ((error as { code?: string }).code === "23505") return taken()
        throw error
      }
      // 비밀번호는 없다 — 초대 메일의 일회용 링크(acceptInvite)로 받은 사람이 정한다(1.3.0 · 견본 첫 비밀번호 welcome1234는 지움 — 어드민 설계)
      await mailInvite(tx, me, (await adminById(tx, id))!, false)
      await record(
        tx,
        actorOf(me),
        "admin.invite",
        { type: "admin", id, label: name },
        `${ROLE_LABEL[d.role as Role]}(으)로 초대함`
      )
      return {
        status: 201,
        body: await detailOf(tx, (await adminById(tx, id))!),
      }
    },
    keyReused()
  )
}

/** PATCH /admin/staff/{id} — 200 · 404 · 409 SELF_LOCKOUT · 422 */
export async function updateStaff(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("바꿀 칸(role · status)을 JSON 객체로 보내 주십시오.")
  const b = body as Record<string, unknown>
  const d = { role: b.role, status: b.status }
  return remembered(
    sql,
    rules,
    `admin:${id}:${me.id}`,
    key,
    d,
    async (tx) => {
      const a = await adminById(tx, id, true)
      if (!a) return notFound(id)
      const errors: { field: string; message: string }[] = []
      if (d.role !== undefined && !isRole(d.role))
        errors.push({ field: "role", message: "역할을 선택하십시오." })
      if (
        d.status !== undefined &&
        d.status !== "active" &&
        d.status !== "disabled"
      )
        errors.push({
          field: "status",
          message:
            "상태는 active(다시 활성화) · disabled(비활성화) 가운데 하나입니다.",
        })
      if (errors.length) return invalid(errors)
      const self = a.id === me.id
      if (
        self &&
        (d.status === "disabled" || (d.role !== undefined && d.role !== a.role))
      )
        return problem(
          409,
          "SELF_LOCKOUT",
          "자기 계정은 바꿀 수 없습니다",
          "자기 역할을 내리거나 자기 계정을 비활성화하면 관리자 계정을 다룰 사람이 없어질 수 있습니다. 다른 최고 관리자에게 요청하십시오."
        )
      const target = { type: "admin", id: a.id, label: a.name }
      if (d.role !== undefined && d.role !== a.role) {
        await tx`update admins set role = ${d.role as Role} where id = ${a.id}`
        await record(
          tx,
          actorOf(me),
          "admin.role",
          target,
          `역할을 「${ROLE_LABEL[a.role]}」에서 「${ROLE_LABEL[d.role as Role]}」로 바꿈`
        )
      }
      if (d.status === "disabled" && a.status !== "disabled") {
        await tx`update admins set status = 'disabled' where id = ${a.id}`
        await dropSessions(tx, a.id)
        // 안 쓴 초대 링크도 못 쓰게 — 다시 활성화해도 옛 링크는 살아나지 않는다(다시 보내기로 새 링크 · 어드민 설계 B14)
        await tx`delete from admin_invites where admin_id = ${a.id}`
        await record(
          tx,
          actorOf(me),
          "admin.disable",
          target,
          "비활성화함(로그인 막음 · 세션 끝냄)"
        )
      }
      if (d.status === "active" && a.status === "disabled") {
        const next = a.last_login_at ? "active" : "invited"
        await tx`update admins set status = ${next} where id = ${a.id}`
        await record(
          tx,
          actorOf(me),
          "admin.enable",
          target,
          next === "active" ? "다시 활성화함" : "다시 활성화함(초대됨으로)"
        )
      }
      return {
        status: 200,
        body: await detailOf(tx, (await adminById(tx, a.id))!),
      }
    },
    keyReused()
  )
}

// ── 초대 링크(1.3.0 · H-2) ─────────────────────────────────

/** 초대 메일 — 새 토큰(그 계정의 앞 링크는 모두 지운다 — 쓴 것까지 · 옛 링크는 TOKEN_EXPIRED)을 링크 조각(#token=)에 싣는다. 받는 곳은 mail_outbox(관리자 쪽)
 *  링크는 어드민 공개 주소(ADMIN_ORIGIN — 배포 필수)에 붙인 절대 주소 · 없으면(로컬 · 검토) 상대 주소 /invite(어드민 설계 B19 · B-73) */
async function mailInvite(
  db: Db,
  by: { name: string },
  a: AdminRow,
  again: boolean
) {
  const token = randomBytes(24).toString("base64url")
  const now = await nowMs(db)
  await db`delete from admin_invites where admin_id = ${a.id}`
  await db`insert into admin_invites (token_hash, admin_id, expires_at)
    values (${sha(token)}, ${a.id}, ${new Date(now + INVITE_HOURS * 3600_000)})`
  const mail = adminInviteMail({
    by: by.name,
    name: a.name,
    role: ROLE_LABEL[a.role],
    hours: INVITE_HOURS,
    link: mailLink("admin", `/invite#token=${token}`),
    again,
  })
  await sendMail(db, a.email, mail.subject, mail.body, now, "admin")
}

/** 첫 관리자 초대(운영 명령 — scripts/ops.ts invite-owner · 계약 밖) — 배포 DB에는 로그인할 관리자가 없다(시드 견본 계정은 검토 모드에서만 로그인 — 위 sample).
 *  견본이 아닌 최고 관리자가 아직 없을 때만 한 번 — 그다음 사람은 어드민 화면에서 초대한다. 한 트랜잭션 · 권고 잠금(둘이 함께 불러도 하나) · 감사 기록에 운영자(누가 · 어디서)만 */
export async function inviteOwner(
  sql: Sql,
  input: { name: string; email: string },
  operator: Actor
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const name = input.name.trim()
  const email = input.email.trim().toLowerCase()
  if (!name || name.length > NAME_MAX)
    return { ok: false, reason: `이름은 1-${NAME_MAX}자` }
  if (!EMAIL.test(email))
    return { ok: false, reason: "이메일은 name@example.com 꼴" }
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(72103)`
    const [owner] = await tx<{ id: string }[]>`
      select id from admins where role = 'super_admin' and not sample and status <> 'disabled' limit 1`
    if (owner)
      return {
        ok: false as const,
        reason: `이미 최고 관리자(${owner.id})가 있다 — 그다음은 어드민 화면 「관리자」에서 초대한다`,
      }
    if (await adminByEmail(tx, email))
      return { ok: false as const, reason: "이미 관리자 목록에 있는 이메일" }
    const [seq] = await tx<
      { n: string }[]
    >`select nextval('admin_seq')::text as n`
    const id = `U-${1000 + Number(seq!.n)}`
    await tx`insert into admins (id, name, email, role, status, created_at, password_hash, sample)
      values (${id}, ${name}, ${email}, 'super_admin', 'invited', ${new Date()}, null, false)`
    await mailInvite(tx, { name: "운영자" }, (await adminById(tx, id))!, false)
    await record(
      tx,
      operator,
      "admin.invite",
      { type: "admin", id, label: name },
      `${ROLE_LABEL.super_admin}(으)로 초대함 — 운영 명령(첫 관리자)`
    )
    return { ok: true as const, id }
  })
}

/** 최고 관리자 다시 초대(운영 명령 — scripts/ops.ts reinvite-owner · 계약 밖) — 첫 초대 링크가 지났거나 유일한 최고 관리자가 비밀번호를 잊으면 화면으로는 빠져나올 길이 없다(관리자 비밀번호 찾기는 범위 밖).
 *  비밀번호 · 세션을 지우고 새 링크를 보낸다. 앞 링크는 못 쓴다 · 감사 기록에 운영자. 비활성 · 견본 · 최고 관리자가 아닌 계정은 거절(그쪽은 화면에서) */
export async function reinviteOwner(
  sql: Sql,
  input: { email: string },
  operator: Actor
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const email = input.email.trim().toLowerCase()
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(72103)`
    const found = await adminByEmail(tx, email)
    if (!found)
      return { ok: false as const, reason: "그 이메일의 관리자가 없다" }
    if (found.sample || found.role !== "super_admin")
      return {
        ok: false as const,
        reason:
          "견본이 아닌 최고 관리자만 — 그 밖은 어드민 화면 「관리자」에서",
      }
    if (found.status === "disabled")
      return {
        ok: false as const,
        reason: "비활성 계정 — 어드민 화면 「관리자」에서 다시 활성화",
      }
    await tx`update admins set status = 'invited', password_hash = null where id = ${found.id}`
    await dropSessions(tx, found.id)
    await mailInvite(
      tx,
      { name: "운영자" },
      (await adminById(tx, found.id))!,
      true
    )
    await record(
      tx,
      operator,
      "admin.invite",
      { type: "admin", id: found.id, label: found.name },
      "다시 초대함 — 비밀번호 · 로그인을 지움 · 운영 명령"
    )
    return { ok: true as const, id: found.id }
  })
}

/** POST /admin/staff/{id}/invite — 초대 메일 다시 보내기. 200 · 404 · 409 NOT_INVITED(초대됨이 아님). 계정 줄을 잠가 같은 순간 두 번이어도 살아 있는 링크는 하나 */
export async function resendInvite(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `resend:${id}:${me.id}`,
    key,
    null,
    async (tx) => {
      const a = await adminById(tx, id, true)
      if (!a) return notFound(id)
      if (a.status !== "invited")
        return problem(
          409,
          "NOT_INVITED",
          "초대됨 계정이 아닙니다",
          a.status === "active"
            ? `${a.name}님은 이미 비밀번호를 정하고 로그인한 계정입니다. 비밀번호를 잊었으면 「비활성화」 뒤 「다시 활성화」로 초대됨으로 돌려 다시 보내십시오.`
            : `${a.name}님은 비활성 계정입니다. 「다시 활성화」로 초대됨으로 돌린 뒤 다시 보내십시오.`
        )
      await mailInvite(tx, me, a, true)
      await record(
        tx,
        actorOf(me),
        "admin.invite",
        { type: "admin", id: a.id, label: a.name },
        "초대 메일을 다시 보냄 — 앞서 보낸 링크는 못 씀"
      )
      return { status: 200, body: await detailOf(tx, a) }
    },
    keyReused()
  )
}

/** 비밀번호 규칙(처음 정할 때 — 지금 비밀번호가 없다) — 어긋나면 칸 오류 문구(어드민 lib/platform.ts passwordProblem과 같다) */
function passwordProblem(pw: string): string | null {
  if (pw.length < PASSWORD_MIN || !/[A-Za-z가-힣]/.test(pw) || !/\d/.test(pw))
    return `비밀번호는 ${PASSWORD_MIN}자 이상, 글자와 숫자를 함께 넣어 주십시오.`
  if (pw.length > PASSWORD_MAX)
    return `비밀번호는 ${PASSWORD_MAX}자까지입니다. 줄여 주십시오.`
  return null
}

/** POST /admin/invites/accept — 초대 메일 링크의 토큰으로 비밀번호를 정한다. 204(세션 없음 — 로그인은 adminCreateSession 하나) · 400 · 409 TOKEN_USED · TOKEN_EXPIRED · 422 password
 *  검사 순서: 본문 꼴 → 토큰(링크가 죽었으면 칸을 고쳐도 소용없다) → 비밀번호 규칙. 링크 줄을 잠근다 — 같은 링크로 동시에 두 번이면 하나만(다른 쪽 TOKEN_USED) */
export async function acceptInvite(sql: Sql, body: unknown): Promise<Reply> {
  const b = (body ?? {}) as { token?: unknown; password?: unknown }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof b.token !== "string" ||
    typeof b.password !== "string"
  )
    return badRequest(
      "초대 링크의 토큰(token)과 새 비밀번호(password)를 글로 보내 주십시오."
    )
  const token = b.token
  const password = b.password
  return sql.begin(async (tx) => {
    // 잠금 순서는 다시 보내기 · 비활성화와 같게 계정 줄 → 링크 줄 — 반대면 서로 기다려 교착(한쪽 500 — W6 재검토 R-03).
    // 계정 줄을 잡은 뒤 링크 줄을 다시 읽는다 — 그사이 다시 보내기가 링크를 지웠으면 없는 링크(TOKEN_EXPIRED)
    const [found] = await tx<
      { admin_id: string }[]
    >`select admin_id from admin_invites where token_hash = ${sha(token)}`
    const a = found ? await adminById(tx, found.admin_id, true) : null
    const [inv] = found
      ? await tx<
          { admin_id: string; expires_at: Date; used_at: Date | null }[]
        >`select admin_id, expires_at, used_at from admin_invites where token_hash = ${sha(token)} for update`
      : []
    if (inv?.used_at)
      return problem(
        409,
        "TOKEN_USED",
        "이미 쓴 초대 링크입니다",
        "이 링크로 비밀번호를 이미 정했습니다. 정한 비밀번호로 로그인하십시오."
      )
    const now = await nowMs(tx)
    if (!inv || !a || inv.expires_at.getTime() < now || a.status !== "invited")
      return problem(
        409,
        "TOKEN_EXPIRED",
        "쓸 수 없는 초대 링크입니다",
        `초대 링크는 보낸 때부터 ${INVITE_HOURS}시간 동안, 가장 최근에 받은 메일의 것만 쓸 수 있습니다. 최고 관리자에게 초대 메일을 다시 보내 달라고 요청하십시오.`
      )
    const wrong = passwordProblem(password)
    if (wrong) return invalid([{ field: "password", message: wrong }])
    await tx`update admins set password_hash = ${await hashPassword(password)}, sample = false where id = ${a.id}`
    await tx`update admin_invites set used_at = ${new Date(now)} where token_hash = ${sha(token)}`
    await tx`delete from admin_invites where admin_id = ${a.id} and token_hash <> ${sha(token)}`
    await record(
      tx,
      actorOf(a),
      "admin.accept",
      { type: "admin", id: a.id, label: a.name },
      "초대 링크로 비밀번호를 정함"
    )
    return { status: 204, body: null }
  })
}

/** 시험 약속 GET /admin/review/mails — 관리자에게 보낸 메일(최근 것부터 · 검토 모드에서만 — 라우트) */
export async function listAdminMails(sql: Sql) {
  const rows = await sql<
    { to_addr: string; subject: string; body: string; sent_at: Date }[]
  >`select to_addr, subject, body, sent_at from mail_outbox where audience = 'admin' order by id desc`
  return rows.map((m) => ({
    to: m.to_addr,
    subject: m.subject,
    body: m.body,
    sentAt: m.sent_at.toISOString(),
  }))
}

// ── 감사 기록 ──────────────────────────────────────────────

const DATE = /^\d{4}-\d{2}-\d{2}$/
const kstDate = (d: Date) =>
  new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10)

export async function listAudit(
  sql: Sql,
  query: {
    actor?: string
    action?: string
    /** 대상 「종류:id」 정확히(1.10.0 · R29) */
    target?: string
    from?: string
    to?: string
    page?: number
    size?: number
    /** 쪽 없이 전부(내려받기) */
    all?: boolean
  },
  st?: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { actor, action, from, to, target } = query
  if (
    target !== undefined &&
    (target.length > 120 || !/^[a-z_]+:.+$/.test(target))
  )
    return badRequest("대상(target)은 「종류:id」 꼴입니다(예 account:acc-1).")
  const [targetType, ...rest] = target?.split(":") ?? []
  const targetId = rest.join(":")
  if (
    action !== undefined &&
    !(AUDIT_ACTIONS as readonly string[]).includes(action)
  )
    return badRequest(
      `행동(action)은 ${AUDIT_ACTIONS.join(" · ")} 가운데 하나입니다.`
    )
  for (const [k, v] of [
    ["from", from],
    ["to", to],
  ] as const)
    if (v !== undefined && !(DATE.test(v) && !Number.isNaN(Date.parse(v))))
      return badRequest(`날짜(${k})는 2026-10-21 꼴입니다.`)
  if (from && to && from > to)
    return badRequest(
      "시작 날짜(from)가 끝 날짜(to)보다 늦습니다. 날짜를 바꿔 주십시오."
    )
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  let rows: AuditRow[] = await sql<AuditRow[]>`
    select * from audit_log
    where true
      ${actor ? sql`and actor_email = ${actor.trim().toLowerCase()}` : sql``}
      ${action ? sql`and action = ${action}` : sql``}
      ${target ? sql`and target_type = ${targetType!} and target_id = ${targetId}` : sql``}
    order by at desc, n desc`
  if (st === "none") rows = []
  if (from) rows = rows.filter((r) => kstDate(r.at) >= from)
  if (to) rows = rows.filter((r) => kstDate(r.at) <= to)
  let items = rows.map(toAudit)
  if (st === "long")
    items = items.map((r, i) =>
      i % 3 === 0
        ? {
            ...r,
            actor: { name: LONG_NAME, email: LONG_EMAIL },
            summary: `${r.summary} — 바뀐 값이 아주 길 때 표 칸이 깨지지 않는지 보는 줄(「이름 · 담당 · 날짜 · 금액 · 메모」 칸을 한꺼번에 고침)`,
          }
        : r
    )
  if (query.all) return { status: 200, body: { items, total: items.length } }
  return { status: 200, body: pageOf(items, page, size) }
}

/** POST /admin/audit/export — 최고 관리자(라우트 audit 권한) · 비밀번호 다시 확인 · 목록 거르기 그대로 · 1만 줄까지 · 감사 excel.audit(거르기 조건) */
export async function exportAudit(
  sql: Sql,
  me: AdminRow,
  body: unknown,
  token: string | undefined
): Promise<FileReply> {
  const b = (body ?? {}) as Record<string, unknown>
  const denied = await passReauth(sql, token, me, b.password)
  if (denied) return denied
  const str = (v: unknown) => (typeof v === "string" ? v : undefined)
  const filter = {
    actor: str(b.actor),
    action: str(b.action),
    target: str(b.target),
    from: str(b.from),
    to: str(b.to),
  }
  const r = await listAudit(sql, { ...filter, all: true })
  if (r.status !== 200) return r
  const items = (r.body as { items: ReturnType<typeof toAudit>[] }).items
  if (items.length > EXPORT_ROW_MAX)
    return invalid([
      {
        field: "from",
        message: `내려받을 기록이 ${items.length.toLocaleString("ko-KR")}줄입니다 — 한 번에 1만 줄까지입니다. 기간을 좁혀 주십시오.`,
      },
    ])
  const said = Object.entries(filter)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join(" · ")
  await record(
    sql,
    actorOf(me),
    "excel.audit",
    { type: "audit", id: "export", label: "감사 기록 내려받기" },
    `감사 기록 ${items.length}줄을 내려받음${said ? ` — ${said}` : ""}`
  )
  return {
    status: 200,
    // 기간을 보냈으면 파일 이름에 기간(6차 고침 24)
    ...(filter.from && filter.to
      ? { fileTag: `${filter.from.slice(0, 10)}_${filter.to.slice(0, 10)}` }
      : {}),
    body: toCsv([
      [
        "시각",
        "관리자",
        "관리자 이메일",
        "행동",
        "대상 종류",
        "대상 id",
        "대상",
        "요약",
      ],
      ...items.map((x) => [
        x.at,
        x.actor.name,
        x.actor.email,
        x.action,
        x.target?.type ?? "",
        x.target?.id ?? "",
        x.target?.label ?? "",
        x.summary,
      ]),
    ]),
  }
}
