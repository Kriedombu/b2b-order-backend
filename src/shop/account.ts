// 계정(계약 「계정」) — 지금 계정 · 내 거래 수 · 로그인 · 파일 올리기 · 가입 · 다시 신청 · 비밀번호 재설정(요청 · 확인) · 비밀번호 바꾸기 · 담당자 정보 ·
// 세금계산서 정보 · 탈퇴. 사용자 웹 목 lib/mock/account.ts와 같은 판정 · 순서. 로그아웃 · 시험 로그인은 src/api.ts
// 규칙: 로그인 시도 제한(검수 7-7 — 이메일마다 연속 5번 실패면 5분 · 없는 이메일도 같게 센다 · 시계는 「지금」 한 곳) · 가입은 대기로 시작하고 로그인된다(R15) ·
//   사업자번호는 검증 숫자(A24) · 동의는 문서 · 판 · 시각(검수 7-1 · W3-20) · 재설정은 없는 이메일이어도 같은 답 · 토큰 30분 · 한 번 ·
//   재설정 · 탈퇴하면 그 계정의 세션을 모두 지운다 · 탈퇴는 진행 중 주문 · 처리 중 환불이 있으면 거절(A22) ·
//   비밀번호 변경 · 담당자 정보 변경은 비밀번호 다시 확인 뒤 10분 안에만(그 세션에 · 확인한 때부터 고정 · 틀린 비밀번호는 로그인과 같은 셈 — 계약 1.9.0)
// 「같은 대상에 하나만」은 DB가: 이메일 하나(탈퇴 포함) · 사업자번호 하나(탈퇴 빼고) — 고유 색인(0002) · 같은 순간 둘이 가입하면 진 쪽은 같은 거절 코드로
import { isPhone } from "./rules.ts"
import { createHash, randomBytes } from "node:crypto"

import type { Sql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { iso, nowMs } from "../clock.ts"
import { remembered } from "../idempotency.ts"
import { hashPassword, verifyPassword } from "../password.ts"
import { type Reply, common, ok, reject } from "../reply.ts"
import {
  dropOtherSessions,
  dropSessions,
  openSession,
  sessionReauthUntil,
  setSessionReauth,
} from "../session.ts"
import { type Account, type Db, loadAccount } from "./data.ts"
import { mailLink, sendMail } from "./mail.ts"
import { passwordResetMail, signupReceivedMail } from "../mail-copy.ts"

const MINUTE = 60_000
const LOCK_AFTER = 5
const LOCK_FOR = 5 * MINUTE
const RESET_FOR = 30 * MINUTE
/** 살아 있는 재설정 링크 상한(합본 O3) */
const RESET_LIVE_MAX = 3
/** 비밀번호 다시 확인이 열어 두는 시간(계약 1.9.0 · 손 시험 ⑤ — 확인한 때부터 고정) */
const REAUTH_FOR = 10 * MINUTE
/** 받는 형식 — 이미지 둘만(계약 1.6.0 · 사용자 결정 2026-10-29 「사업자 등록증은 이미지만 받자. pdf는 코드 포함되어있으면 골아플거같아」) */
export const FILE_TYPES = ["image/jpeg", "image/png"] as const

/** 형식은 파일 내용(첫 바이트)으로 정한다 — 브라우저가 적어 보낸 형식은 믿지 않는다(아무 바이트나 「image/png」로 보낼 수 있다). 모르면 null */
export function sniffImage(b: Uint8Array): (typeof FILE_TYPES)[number] | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
    return "image/jpeg"
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (b.length >= png.length && png.every((v, i) => b[i] === v))
    return "image/png"
  return null
}
/** 사업자등록증 상한 4MB(4,194,304바이트 — 계약 1.14.0 가 · 데모 배포처 Vercel 함수 요청 본문 4.5MB 안 — vercel.com/docs/functions/limitations) */
export const FILE_MAX = 4 * 1024 * 1024

/** 계약 Me */
export const toMe = (a: Account) => ({
  id: a.id,
  email: a.email,
  status: a.status,
  appliedAt: a.appliedAt,
  rejectReason: a.rejectReason,
  company: a.company,
  manager: a.manager,
  grade: a.gradeName,
  permissions: a.permissions,
})

const isText = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && v.trim().length >= min && v.length <= max
const isEmail = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 254 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)

/** 사업자등록번호 검증 숫자(국세청 규칙 — 가중치 1 3 7 1 3 7 1 3 5 · 9번째 자리 ×5의 10의 자리를 더함) — 목 bizNoValid와 같다 */
export function bizNoValid(v: string): boolean {
  if (!/^[0-9]{10}$/.test(v)) return false
  const d = [...v].map(Number)
  const w = [1, 3, 7, 1, 3, 7, 1, 3, 5]
  let sum = w.reduce((s, x, i) => s + x * (d[i] ?? 0), 0)
  sum += Math.floor(((d[8] ?? 0) * 5) / 10)
  return (10 - (sum % 10)) % 10 === d[9]
}

type Company = Account["company"]
type Manager = Account["manager"]

const ZIP_RE = /^[0-9]{5}$/

/** 회사 정보(요청 — CompanyInput · 1.10.0: 우편번호 필수 · 전화 꼴) */
const companyOf = (v: unknown): Company | null => {
  const c = (v ?? {}) as Record<string, unknown>
  return isText(c.name, 1, 60) &&
    typeof c.bizNo === "string" &&
    isText(c.ceo, 1, 30) &&
    isText(c.address, 1, 120) &&
    isPhone(c.phone) &&
    typeof c.zip === "string" &&
    ZIP_RE.test(c.zip)
    ? {
        name: c.name.trim(),
        bizNo: c.bizNo,
        ceo: c.ceo.trim(),
        address: c.address.trim(),
        phone: c.phone.trim(),
        zip: c.zip,
      }
    : null
}

const managerOf = (v: unknown): Manager | null => {
  const m = (v ?? {}) as Record<string, unknown>
  return isText(m.name, 1, 30) && isPhone(m.phone) && isEmail(m.email)
    ? { name: m.name.trim(), phone: m.phone.trim(), email: m.email }
    : null
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex")

/** 탈퇴가 아닌 계정을 이메일로(대소문자 무시) */
async function idByEmail(db: Db, email: string): Promise<string | null> {
  const [a] = await db<{ id: string }[]>`
    select id from accounts where lower(email) = ${email.toLowerCase()} and status <> 'withdrawn'`
  return a?.id ?? null
}

async function passwordOf(db: Db, id: string): Promise<string> {
  const [a] = await db<{ password_hash: string }[]>`
    select password_hash from accounts where id = ${id}`
  return a?.password_hash ?? ""
}

// ── 지금 계정 · 내 거래 수 ─────────────────────────────────

export async function getMySummary(sql: Sql, acc: Account): Promise<Reply> {
  const now = await nowMs(sql)
  const [s] = await sql<
    {
      quotes: number
      awaiting: number
      shipping: number
      cart: number
    }[]
  >`
    select
      (select count(*)::int from quotes where account_id = ${acc.id}
        and (status = 'requested'
          or (status = 'offered' and (valid_until is null or valid_until >= ${new Date(now)})))) as quotes,
      (select count(*)::int from orders where account_id = ${acc.id} and status = 'awaiting_payment') as awaiting,
      (select count(*)::int from orders where account_id = ${acc.id} and status = 'shipped') as shipping,
      (select count(*)::int from cart_lines where account_id = ${acc.id}) as cart`
  return ok({
    quotesInProgress: s!.quotes,
    awaitingPayment: s!.awaiting,
    shipping: s!.shipping,
    cartLines: s!.cart,
  })
}

// ── 로그인 ─────────────────────────────────────────────────

/** 로그인 — 성공이면 Me와 새 세션 토큰(라우트가 쿠키로). 연속 5번 실패면 5분 막음(429 · retryAfter).
 *  실패 셈은 이메일 줄을 잠그고 센다 — 같은 이메일로 동시에 틀려도 셈이 빠지지 않는다 */
export async function login(
  sql: Sql,
  rules: Settings,
  body: unknown
): Promise<Reply & { token?: string }> {
  const b = (body ?? {}) as { email?: unknown; password?: unknown }
  if (!isEmail(b.email) || typeof b.password !== "string")
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "이메일과 비밀번호를 입력해 주십시오."
    )
  const key = b.email.toLowerCase()
  const password = b.password
  const email = b.email
  const r = await sql.begin(async (tx): Promise<Reply & { id?: string }> => {
    const found: { id: string | null; withdrawn: boolean } = {
      id: null,
      withdrawn: false,
    }
    const stop = await attempt(
      tx,
      rules,
      key,
      async () => {
        found.id = await idByEmail(tx, email)
        if (found.id !== null)
          return verifyPassword(password, await passwordOf(tx, found.id))
        // 살아 있는 계정이 없으면 탈퇴 계정 — 비밀번호가 맞을 때만 「탈퇴한 계정」(1.10.0 · 정책 ⑫ — 계정이 있는지 드러내지 않게)
        const [w] = await tx<{ password_hash: string }[]>`
          select password_hash from accounts where lower(email) = ${email.toLowerCase()}
            and status = 'withdrawn' order by applied_at desc nulls last limit 1`
        found.withdrawn =
          w !== undefined && (await verifyPassword(password, w.password_hash))
        return found.withdrawn
      },
      () => reject(rules, "auth", 401, "INVALID_CREDENTIALS", "auth-rejected")
    )
    return stop ?? { ...ok(null), id: found.id ?? undefined }
  })
  if (r.status !== 200) return r
  if (!r.id)
    return reject(rules, "auth", 403, "ACCOUNT_WITHDRAWN", "auth-rejected")
  const acc = (await loadAccount(sql, r.id))!
  // 정지된 거래처(1.10.0 · 8-①) — 비밀번호가 맞아도 세션을 열지 않는다
  if (acc.status === "suspended")
    return reject(rules, "auth", 403, "ACCOUNT_SUSPENDED", "auth-rejected")
  return { ...ok(toMe(acc)), token: await openSession(sql, acc.id) }
}

/** 비밀번호 시도 셈 — 로그인 · 비밀번호 다시 확인이 같이 쓴다(계약 1.9.0 · 결정 9절 2 — 표 login_fails · 키 = 로그인 이메일 소문자 · 연속 5번 → 5분).
 *  키 줄을 잠그고 센다 — 막힌 동안은 맞아도 429(비밀번호를 대조하지 않음) · 틀리면 셈(다섯째는 429 · 아니면 wrong) · 맞으면 셈을 지우고 null.
 *  tx는 트랜잭션 — 거절을 돌려줘도(던지지 않으므로) 셈은 남는다 */
async function attempt(
  tx: Db,
  rules: Settings,
  key: string,
  right: () => Promise<boolean>,
  wrong: () => Reply
): Promise<Reply | null> {
  const now = await nowMs(tx)
  await tx`insert into login_fails (email_key, count, until_ms) values (${key}, 0, null) on conflict do nothing`
  const [f] = await tx<{ count: number; until_ms: string | null }[]>`
    select count, until_ms::text from login_fails where email_key = ${key} for update`
  const until = f?.until_ms == null ? null : Number(f.until_ms)
  if (until !== null && now < until)
    return reject(rules, "auth", 429, "TOO_MANY_ATTEMPTS", "auth-rejected", {
      retryAfter: Math.ceil((until - now) / 1000),
    })
  if (!(await right())) {
    const count = until !== null ? 1 : (f?.count ?? 0) + 1
    await tx`update login_fails set count = ${count},
      until_ms = ${count >= LOCK_AFTER ? now + LOCK_FOR : null} where email_key = ${key}`
    return count >= LOCK_AFTER
      ? reject(rules, "auth", 429, "TOO_MANY_ATTEMPTS", "auth-rejected", {
          retryAfter: LOCK_FOR / 1000,
        })
      : wrong()
  }
  await tx`delete from login_fails where email_key = ${key}`
  return null
}

// ── 비밀번호 다시 확인(계약 1.9.0 · 손 시험 ⑤) ─────────────

const reauthState = (until: number | null) => ({
  until: until === null ? null : iso(until),
})

/** 이 세션의 「최근 확인」이 아직이면 끝나는 때(ms) · 확인하지 않았거나 지났으면 null */
async function reauthUntil(
  sql: Sql,
  token: string | undefined
): Promise<number | null> {
  const until = await sessionReauthUntil(sql, token)
  return until !== null && (await nowMs(sql)) < until ? until : null
}

/** getReauth — 로그인(라우트가 401) → 200(until 또는 null) */
export async function getReauth(
  sql: Sql,
  token: string | undefined
): Promise<Reply> {
  return ok(reauthState(await reauthUntil(sql, token)))
}

/** reauthenticate — 400 → 429 → 401 WRONG_PASSWORD(셈은 로그인과 같이) · 맞으면 이 세션에 지금 + 10분(고정 — 저장해도 늘지 않음) */
export async function reauthenticate(
  sql: Sql,
  rules: Settings,
  acc: Account,
  token: string | undefined,
  body: unknown
): Promise<Reply> {
  const password = (body as { password?: unknown } | undefined)?.password
  if (typeof password !== "string")
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "현재 비밀번호(password)를 보내 주십시오."
    )
  return sql.begin(async (tx) => {
    const stop = await attempt(
      tx,
      rules,
      acc.email.toLowerCase(),
      async () => verifyPassword(password, await passwordOf(tx, acc.id)),
      () => reject(rules, "auth", 401, "WRONG_PASSWORD", "auth-rejected")
    )
    if (stop) return stop
    const until = (await nowMs(tx)) + REAUTH_FOR
    await setSessionReauth(tx, token ?? "", until)
    return ok(reauthState(until))
  })
}

/** 쓰기 둘(비밀번호 · 담당자 정보)의 문 — 확인하지 않았거나 지났으면 403 REAUTH_REQUIRED(바뀌지 않음) */
export async function needReauth(
  sql: Sql,
  rules: Settings,
  token: string | undefined
): Promise<Reply | null> {
  return (await reauthUntil(sql, token)) === null
    ? reject(rules, "auth", 403, "REAUTH_REQUIRED", "auth-rejected")
    : null
}

// ── 파일 · 가입 ─────────────────────────────────────────────

/** 파일 올리기 — JPG · PNG · 4MB까지(1.14.0)(아니면 409 FILE_INVALID — 형식은 내용으로 판정). 내용까지 저장한다(어드민 사업자등록증 보기 — 저장하는 형식도 내용으로 판정한 값) */
export async function uploadFile(
  sql: Sql,
  rules: Settings,
  file: File | null
): Promise<Reply> {
  if (!file)
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "파일(file)을 하나 보내 주십시오."
    )
  if (file.size > FILE_MAX || file.size === 0)
    return reject(rules, "signup", 409, "FILE_INVALID", "signup-rejected")
  const data = Buffer.from(await file.arrayBuffer())
  const type = sniffImage(data)
  if (type === null)
    return reject(rules, "signup", 409, "FILE_INVALID", "signup-rejected")
  // 무작위 id — 차례 번호면 남의 등록증 id를 짐작할 수 있었다(합본 D19)
  const id = `up-${randomBytes(12).toString("base64url")}`
  await sql`insert into uploads (id, name, size, content_type, data)
    values (${id}, ${file.name}, ${file.size}, ${type}, ${data})`
  return ok({ id, name: file.name, size: file.size }, 201)
}

/** 올린 파일 — 다른 계정이 이미 쓴 파일이면 null(한 파일 = 한 계정 · 합본 R20 — 같은 id로 가입 두 건이 들어갔다) */
async function uploadOf(db: Db, id: string, me: string | null = null) {
  const [used] = await db`
    select 1 from accounts where biz_cert_file_id = ${id} and id <> ${me ?? ""}`
  if (used) return null
  const [f] = await db<{ name: string; size: number; content_type: string }[]>`
    select name, size, content_type from uploads where id = ${id}`
  return f ?? null
}

/** 고유 색인에 걸렸으면 그 거절 코드 — 아니면 그대로 던진다 */
function takenCode(error: unknown): "EMAIL_TAKEN" | "BIZNO_TAKEN" | null {
  const e = error as { code?: string; constraint_name?: string }
  if (e.code !== "23505") return null
  if (e.constraint_name === "accounts_email_one") return "EMAIL_TAKEN"
  if (e.constraint_name === "accounts_bizno_one") return "BIZNO_TAKEN"
  return null
}

/** 가입 — 대기 계정을 만들고 로그인(토큰 — 라우트가 쿠키로). 거절 순서는 계약 SignupRejectionCode 순서.
 *  같은 키로 다시 보내면(연결이 끊겨) 처음 결과 + 그 계정의 새 세션 — 쿠키를 못 받은 채 끝나지 않게(목과 같다) */
export async function signup(
  sql: Sql,
  rules: Settings,
  body: unknown,
  key: string | null
): Promise<Reply & { token?: string }> {
  let made: string | null = null
  const r = await remembered(sql, rules, "signup", key, body, async (tx) => {
    const b = (body ?? {}) as Record<string, unknown>
    const company = companyOf(b.company)
    const manager = managerOf(b.manager)
    if (
      !isEmail(b.email) ||
      !isText(b.password, 8, 128) ||
      !company ||
      !manager ||
      typeof b.bizCertFileId !== "string" ||
      !Array.isArray(b.agreements)
    )
      return common(
        rules,
        400,
        "BAD_REQUEST",
        "bad-request",
        "이메일 · 비밀번호(8자 이상) · 회사 · 담당자 · 사업자등록증 · 동의를 확인해 주십시오."
      )
    const agreed = (
      b.agreements as { doc?: unknown; version?: unknown }[]
    ).filter((a) =>
      rules.documents.some((d) => d.doc === a?.doc && d.version === a?.version)
    )
    if (rules.documents.some((d) => !agreed.some((a) => a.doc === d.doc)))
      return reject(
        rules,
        "signup",
        409,
        "AGREEMENT_REQUIRED",
        "signup-rejected"
      )
    if (!bizNoValid(company.bizNo))
      return reject(rules, "signup", 409, "BIZNO_INVALID", "signup-rejected")
    const email = b.email
    const [taken] =
      await tx`select 1 from accounts where lower(email) = ${email.toLowerCase()} and status <> 'withdrawn'`
    if (taken)
      return reject(rules, "signup", 409, "EMAIL_TAKEN", "signup-rejected")
    const [bizTaken] = await tx`
      select 1 from accounts where biz_no = ${company.bizNo} and status <> 'withdrawn'`
    if (bizTaken)
      return reject(rules, "signup", 409, "BIZNO_TAKEN", "signup-rejected")
    const file = await uploadOf(tx, b.bizCertFileId)
    if (!file)
      return reject(rules, "signup", 409, "FILE_INVALID", "signup-rejected")
    const now = await nowMs(tx)
    const [seq] = await tx<
      { n: string }[]
    >`select nextval('account_seq')::text as n`
    const id = `acc-new-${seq!.n}`
    const hash = await hashPassword(b.password as string)
    try {
      await tx.savepoint(
        (sp) =>
          sp`insert into accounts ${sp({
            id,
            email,
            status: "pending",
            reject_reason: null,
            grade_id: null,
            company_name: company.name,
            biz_no: company.bizNo,
            ceo: company.ceo,
            address: company.address,
            phone: company.phone,
            zip: company.zip,
            manager_name: manager.name,
            manager_phone: manager.phone,
            manager_email: manager.email,
            discount_rate: 0,
            offer_all: false,
            offer_except: [],
            offer_categories: [],
            password_hash: hash,
            review_short: "새 가입(승인 대기)",
            review_story: "화면에서 방금 가입한 계정",
            applied_at: new Date(now),
            first_applied_at: new Date(now),
            biz_cert_file_id: b.bizCertFileId as string,
            biz_cert_name: file.name,
            biz_cert_size: file.size,
            biz_cert_type: file.content_type,
            previous_reject_reason: null,
            agreements: sp.json(
              agreed.map((a) => ({
                doc: a.doc as string,
                version: a.version as string,
                at: iso(now),
              }))
            ),
          })}`
      )
    } catch (error) {
      const code = takenCode(error)
      if (!code) throw error
      return reject(rules, "signup", 409, code, "signup-rejected")
    }
    const mail = signupReceivedMail()
    await sendMail(tx, manager.email || email, mail.subject, mail.body, now)
    made = id
    return ok(toMe((await loadAccount(tx, id))!), 201)
  })
  const id = made ?? (r.status === 201 ? (r.body as { id: string }).id : null)
  return id ? { ...r, token: await openSession(sql, id) } : r
}

/** 반려 뒤 다시 신청 — 반려 계정만(NOT_REJECTED) · 회사 정보와 사업자등록증을 고쳐 대기로. 지난 반려 사유는 남긴다(CC-13).
 *  재전송 기록은 세션 토큰 범위(탈퇴와 같은 까닭 — 목과 같다) */
export async function resubmitSignup(
  sql: Sql,
  rules: Settings,
  token: string | undefined,
  accountOf: (db: Db) => Promise<Account | null>,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `resubmit:${sha(token ?? "")}`,
    key,
    body,
    async (tx) => {
      const acc = await accountOf(tx)
      if (!acc) return common(rules, 401, "UNAUTHORIZED", "unauthorized")
      // 정지된 거래처(1.10.0 · 계약 머리 — 세션이 필요한 연산은 403)
      if (acc.status === "suspended")
        return common(rules, 403, "ACCOUNT_SUSPENDED", "account-suspended")
      const me = (await loadAccount(tx, acc.id, { lock: true }))!
      if (me.status !== "rejected")
        return reject(rules, "signup", 409, "NOT_REJECTED", "signup-rejected")
      const b = (body ?? {}) as Record<string, unknown>
      const company = companyOf(b.company)
      if (!company || typeof b.bizCertFileId !== "string")
        return common(
          rules,
          400,
          "BAD_REQUEST",
          "bad-request",
          "회사 정보와 사업자등록증 파일을 확인해 주십시오."
        )
      if (!bizNoValid(company.bizNo))
        return reject(rules, "signup", 409, "BIZNO_INVALID", "signup-rejected")
      const [taken] = await tx`
      select 1 from accounts where id <> ${me.id} and biz_no = ${company.bizNo} and status <> 'withdrawn'`
      if (taken)
        return reject(rules, "signup", 409, "BIZNO_TAKEN", "signup-rejected")
      const file = await uploadOf(tx, b.bizCertFileId, me.id)
      if (!file)
        return reject(rules, "signup", 409, "FILE_INVALID", "signup-rejected")
      const now = await nowMs(tx)
      try {
        await tx.savepoint(
          (sp) => sp`update accounts set
          company_name = ${company.name}, biz_no = ${company.bizNo}, ceo = ${company.ceo},
          address = ${company.address}, phone = ${company.phone}, zip = ${company.zip},
          first_applied_at = coalesce(first_applied_at, ${new Date(now)}),
          status = 'pending', previous_reject_reason = ${me.rejectReason}, reject_reason = null,
          applied_at = ${new Date(now)}, biz_cert_file_id = ${b.bizCertFileId as string},
          biz_cert_name = ${file.name}, biz_cert_size = ${file.size}, biz_cert_type = ${file.content_type}
          where id = ${me.id}`
        )
      } catch (error) {
        if (takenCode(error) !== "BIZNO_TAKEN") throw error
        return reject(rules, "signup", 409, "BIZNO_TAKEN", "signup-rejected")
      }
      return ok(toMe((await loadAccount(tx, me.id))!))
    }
  )
}

// ── 비밀번호 ───────────────────────────────────────────────

/** 재설정 메일 — 없는 이메일이어도 같은 답(202). 있으면 30분짜리 토큰을 메일로(토큰은 해시만 저장) */
export async function requestPasswordReset(
  sql: Sql,
  body: unknown
): Promise<Reply> {
  const email = (body as { email?: unknown } | undefined)?.email
  const id = isEmail(email) ? await idByEmail(sql, email) : null
  // 살아 있는 재설정 링크가 셋이면 더 보내지 않는다(합본 O3 — 12번 모두 메일이 나갔다). 응답은 늘 202(계정이 있는지 드러내지 않음)
  const live = id
    ? (
        await sql<
          { n: number }[]
        >`select count(*)::int as n from password_reset_tokens
          where account_id = ${id} and expires_at > ${new Date(await nowMs(sql))}`
      )[0]!.n
    : 0
  if (id && live < RESET_LIVE_MAX) {
    const now = await nowMs(sql)
    const token = randomBytes(24).toString("base64url")
    const acc = (await loadAccount(sql, id))!
    await sql.begin(async (tx) => {
      await tx`insert into password_reset_tokens (token_hash, account_id, expires_at)
        values (${sha(token)}, ${id}, ${new Date(now + RESET_FOR)})`
      const mail = passwordResetMail(
        mailLink("shop", `/password-reset?token=${token}`)
      )
      await sendMail(tx, acc.email, mail.subject, mail.body, now)
    })
  }
  return { status: 202, body: null }
}

/** 새 비밀번호 — 토큰 한 번 · 30분. 바꾸면 그 계정의 세션을 모두 지운다(다시 로그인). 토큰 줄을 잠가 두 번 쓰지 못하게 */
export async function confirmPasswordReset(
  sql: Sql,
  rules: Settings,
  body: unknown
): Promise<Reply> {
  const b = (body ?? {}) as { token?: unknown; password?: unknown }
  if (typeof b.token !== "string" || !isText(b.password, 8, 128))
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "새 비밀번호를 8자 이상 입력해 주십시오."
    )
  const token = b.token
  const hash = await hashPassword(b.password)
  return sql.begin(async (tx) => {
    const [t] = await tx<
      { account_id: string; expires_at: Date; used: boolean }[]
    >`
      select account_id, expires_at, used from password_reset_tokens where token_hash = ${sha(token)} for update`
    if (t?.used)
      return reject(rules, "auth", 409, "TOKEN_USED", "auth-rejected")
    if (!t || (await nowMs(tx)) > t.expires_at.getTime())
      return reject(rules, "auth", 409, "TOKEN_EXPIRED", "auth-rejected")
    await tx`update password_reset_tokens set used = true where token_hash = ${sha(token)}`
    await tx`update accounts set password_hash = ${hash} where id = ${t.account_id}`
    await dropSessions(tx, t.account_id)
    return { status: 204, body: null }
  })
}

/** 비밀번호 바꾸기 — 다시 확인 뒤 10분 안에 새 비밀번호만(계약 1.9.0 — 지금 비밀번호 칸 없음). 차례 401(라우트) → 403 REAUTH_REQUIRED → 400.
 *  바꾸면 지금 세션만 남기고 다른 세션을 지운다(합본 R21 · 정책 ① 2026-11-10 — 1.9.0 때는 범위 밖이었다). 지금 세션의 다시 확인 창은 그대로 */
export async function changePassword(
  sql: Sql,
  rules: Settings,
  acc: Account,
  token: string | undefined,
  body: unknown
): Promise<Reply> {
  const need = await needReauth(sql, rules, token)
  if (need) return need
  const b = (body ?? {}) as { next?: unknown }
  if (!isText(b.next, 8, 128))
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "새 비밀번호를 8자 이상 입력해 주십시오."
    )
  const hash = await hashPassword(b.next)
  await sql.begin(async (tx) => {
    await tx`update accounts set password_hash = ${hash} where id = ${acc.id}`
    if (token) await dropOtherSessions(tx, acc.id, token)
    else await dropSessions(tx, acc.id)
  })
  return { status: 204, body: null }
}

// ── 내 정보 ────────────────────────────────────────────────

/** 담당자 정보 바꾸기(R14) — 회사 · 사업자 정보는 바꾸지 않는다(Q7 — 문의로). 다시 확인 뒤 10분 안에만(계약 1.9.0 · 차례 401 → 403 → 400) */
export async function updateProfile(
  sql: Sql,
  rules: Settings,
  acc: Account,
  token: string | undefined,
  body: unknown
): Promise<Reply> {
  const need = await needReauth(sql, rules, token)
  if (need) return need
  const manager = managerOf(
    (body as { manager?: unknown } | undefined)?.manager
  )
  if (!manager)
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "담당자 이름(30자까지) · 연락처 · 이메일을 확인해 주십시오."
    )
  await sql`update accounts set manager_name = ${manager.name}, manager_phone = ${manager.phone},
    manager_email = ${manager.email} where id = ${acc.id}`
  return ok(toMe((await loadAccount(sql, acc.id))!))
}

/** 회사 연락처 고치기(1.10.0 · 요청서 8-② · 결정 ⑩) — 전화 · 우편번호 · 주소 세 칸만 · 다시 확인 뒤 10분 안에만.
 *  상호 · 사업자등록번호 · 대표자 등 다른 칸을 보내면 400(문의로 — Q7). 얼린 주문 배송지 · 세금계산서 정보는 그대로 */
export async function updateCompany(
  sql: Sql,
  rules: Settings,
  acc: Account,
  token: string | undefined,
  body: unknown,
  key: string | null
): Promise<Reply> {
  // 다시 확인은 기억 밖(확인 뒤 같은 키로 다시 보내면 고쳐진다) — 칸 판정 · 고치기만 기억(계정 범위)
  const need = await needReauth(sql, rules, token)
  if (need) return need
  return remembered(sql, rules, `company:${acc.id}`, key, body, (tx) =>
    writeCompany(tx, rules, acc, body)
  )
}
async function writeCompany(
  sql: Db,
  rules: Settings,
  acc: Account,
  body: unknown
): Promise<Reply> {
  const b = (body ?? {}) as Record<string, unknown>
  const extra = Object.keys(b).filter(
    (k) => k !== "phone" && k !== "zip" && k !== "address"
  )
  if (
    extra.length ||
    !isPhone(b.phone) ||
    typeof b.zip !== "string" ||
    !ZIP_RE.test(b.zip) ||
    !isText(b.address, 1, 120)
  )
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      extra.length
        ? "상호 · 사업자등록번호 · 대표자는 직접 고칠 수 없습니다. 고객센터로 문의해 주십시오."
        : "전화(0으로 시작하는 번호) · 우편번호(숫자 5자리) · 주소를 확인해 주십시오."
    )
  await sql`update accounts set phone = ${b.phone.trim()}, zip = ${b.zip},
    address = ${b.address.trim()} where id = ${acc.id}`
  return ok(toMe((await loadAccount(sql, acc.id))!))
}

/** 가입 신청 취소(1.10.0 · 정책 ⑬) — 승인 대기 · 반려 계정만(아니면 409 NOT_PENDING) · 계정은 탈퇴 · 세션을 지운다
 *  재전송 범위는 세션 토큰(다시 신청 · 탈퇴와 같음) — 세션을 지운 뒤 같은 키로 와도 처음 결과(204) */
export async function cancelSignup(
  sql: Sql,
  rules: Settings,
  token: string | undefined,
  accountOf: (db: Db) => Promise<Account | null>,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `signup-cancel:${sha(token ?? "")}`,
    key,
    null,
    async (tx) => {
      const acc = await accountOf(tx)
      if (!acc) return common(rules, 401, "UNAUTHORIZED", "unauthorized")
      // 정지된 거래처(1.10.0 · 계약 머리 — 세션이 필요한 연산은 403)
      if (acc.status === "suspended")
        return common(rules, 403, "ACCOUNT_SUSPENDED", "account-suspended")
      const [a] = await tx<{ status: string }[]>`
      select status from accounts where id = ${acc.id} for update`
      if (a?.status !== "pending" && a?.status !== "rejected")
        return reject(rules, "signup", 409, "NOT_PENDING", "signup-rejected")
      await tx`update accounts set status = 'withdrawn' where id = ${acc.id}`
      await dropSessions(tx, acc.id)
      return { status: 204, body: null }
    }
  )
}

type TaxInfo = {
  companyName: string
  bizNo: string
  ceo: string
  businessType: string
  businessItem: string
  email: string
}
const taxOut = (t: TaxInfo) => ({
  companyName: t.companyName,
  bizNo: t.bizNo,
  ceo: t.ceo,
  businessType: t.businessType,
  businessItem: t.businessItem,
  email: t.email,
})

export async function getTaxInfo(sql: Sql, acc: Account): Promise<Reply> {
  const [a] = await sql<{ tax_info: TaxInfo | null }[]>`
    select tax_info from accounts where id = ${acc.id}`
  return ok(a?.tax_info ? taxOut(a.tax_info) : null)
}

/** 세금계산서 정보 저장(통째로 바꿈 — A17) */
export async function saveTaxInfo(
  sql: Sql,
  rules: Settings,
  acc: Account,
  body: unknown
): Promise<Reply> {
  const b = (body ?? {}) as Record<string, unknown>
  if (
    !isText(b.companyName, 1, 60) ||
    typeof b.bizNo !== "string" ||
    !/^[0-9]{10}$/.test(b.bizNo) ||
    !isText(b.ceo, 1, 30) ||
    !isText(b.businessType, 1, 30) ||
    !isText(b.businessItem, 1, 30) ||
    !isEmail(b.email)
  )
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-request",
      "상호 · 사업자등록번호(숫자 10자리) · 대표자 · 업태 · 종목 · 수신 이메일을 확인해 주십시오."
    )
  const info: TaxInfo = {
    companyName: b.companyName.trim(),
    bizNo: b.bizNo,
    ceo: b.ceo.trim(),
    businessType: b.businessType.trim(),
    businessItem: b.businessItem.trim(),
    email: b.email,
  }
  await sql`update accounts set tax_info = ${sql.json(info)} where id = ${acc.id}`
  return ok(taxOut(info))
}

// ── 탈퇴 ───────────────────────────────────────────────────

const ACTIVE = [
  "awaiting_payment",
  "paid",
  "preparing",
  "cancel_requested",
  "return_requested",
]

/** 탈퇴(검수 7-2 · A22) — 비밀번호 확인 · 진행 중 주문 · 처리 중 환불이 있으면 거절. 되면 세션을 모두 지운다.
 *  재전송 기록은 세션 토큰 범위(탈퇴하면 세션이 사라져, 계정 범위면 같은 키로 다시 보낸 요청이 401이 된다 — 목과 같다).
 *  계정 줄을 잠근다 — 같은 순간의 주문 제출과 하나씩(주문이 먼저면 HAS_ACTIVE_ORDERS) */
export async function withdraw(
  sql: Sql,
  rules: Settings,
  token: string | undefined,
  accountOf: (db: Db) => Promise<Account | null>,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `withdraw:${sha(token ?? "")}`,
    key,
    body,
    async (tx) => {
      const acc = await accountOf(tx)
      if (!acc) return common(rules, 401, "UNAUTHORIZED", "unauthorized")
      // 정지된 거래처(1.10.0 · 계약 머리 — 세션이 필요한 연산은 403)
      if (acc.status === "suspended")
        return common(rules, 403, "ACCOUNT_SUSPENDED", "account-suspended")
      await loadAccount(tx, acc.id, { lock: true })
      const password = (body as { password?: unknown } | undefined)?.password
      if (typeof password !== "string")
        return common(
          rules,
          400,
          "BAD_REQUEST",
          "bad-request",
          "비밀번호를 입력해 주십시오."
        )
      if (!(await verifyPassword(password, await passwordOf(tx, acc.id))))
        return reject(
          rules,
          "withdraw",
          409,
          "WRONG_PASSWORD",
          "withdraw-rejected"
        )
      const [o] = await tx<{ active: number; refund: number }[]>`
      select count(*) filter (where status = any(${ACTIVE}))::int as active,
        count(*) filter (where pay_status = 'refund_pending')::int as refund
      from orders where account_id = ${acc.id}`
      if (o!.active)
        return reject(
          rules,
          "withdraw",
          409,
          "HAS_ACTIVE_ORDERS",
          "withdraw-rejected",
          // 진행 중 주문 수(1.10.0 · F가-17 — 탈퇴 창이 건수를 보인다)
          { count: o!.active }
        )
      if (o!.refund)
        return reject(
          rules,
          "withdraw",
          409,
          "HAS_PENDING_REFUND",
          "withdraw-rejected"
        )
      await tx`update accounts set status = 'withdrawn' where id = ${acc.id}`
      // 탈퇴 화면의 약속(「장바구니 · 견적함은 지워집니다」 — 사용자 웹 U26) 그대로 지운다. 주문 · 견적 기록은 거래 기록이라 남긴다
      await tx`delete from cart_lines where account_id = ${acc.id}`
      await tx`delete from quote_basket_lines where account_id = ${acc.id}`
      await dropSessions(tx, acc.id)
      return { status: 204, body: null }
    }
  )
}
