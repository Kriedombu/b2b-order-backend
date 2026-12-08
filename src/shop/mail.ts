// 보낼 메일(A16) — 표 mail_outbox에 쌓고(시험 약속 testListMails가 읽는다), 발송 수단이 있으면 보낸다(W7 D3 마 — Gmail 계정의 Apps Script 웹 앱 · deploy/apps-script)
// 쌓기는 연산의 트랜잭션 안에서 · 보내기는 커밋 뒤에 따로 — 요청이 쌓으면 응답 뒤 바로(kickMail — src/app.ts), 놓친 것 · 실패는 예약 작업(입금 기한 작업 끝)이 다시 보낸다
// 여럿이 보내도 한 통은 한 번 — 줄을 잠깐 붙잡고(next_try_at을 앞으로 · skip locked) 보낸 뒤 상태를 쓴다. 보내거나 그만두면 본문의 링크 토큰을 가린다(R-05)
// 시각은 「지금」(시험 시계) — 목 sendMail과 같다. 발송 시각 · 다시 보내기는 DB 시각(검토 모드는 보내지 않는다)
import { AsyncLocalStorage } from "node:async_hooks"

import type { Sql } from "postgres"

import { loadConfig } from "../config.ts"
import { logLine } from "../log.ts"
import { reportError } from "../sentry.ts"
import type { Db } from "./data.ts"

/** 요청 하나의 범위 — 그 안에서 메일을 쌓았는가(src/app.ts가 응답 뒤 kickMail) */
export const mailScope = new AsyncLocalStorage<{ queued: boolean }>()

export async function sendMail(
  db: Db,
  to: string,
  subject: string,
  body: string,
  now: number,
  /** 받는 쪽 — 거래처(기본) · 관리자(초대 메일 — 어드민 시험 약속 adminTestListMails가 읽는다) */
  audience: "shop" | "admin" = "shop"
) {
  await db`insert into mail_outbox (to_addr, subject, body, sent_at, audience)
    values (${to}, ${subject}, ${body}, ${new Date(now)}, ${audience})`
  const scope = mailScope.getStore()
  if (scope) scope.queued = true
}

/** 거래 알림을 받을 주소(6차 고침 10) — 담당자 이메일(화면 「알림 받을 이메일」), 비었으면 로그인 이메일.
 *  비밀번호 재설정(계정 되찾기)은 이것을 쓰지 않고 로그인 이메일로 보낸다 */
export const noticeTo = (acc: {
  email: string
  manager?: { email: string } | null
}): string => acc.manager?.email || acc.email

let origins: { shop: string; admin: string } | null = null

/** 메일 속 링크 — 그 표면의 공개 주소(WEB_ORIGIN · ADMIN_ORIGIN)가 있으면 절대 주소, 없으면(로컬 · 검토) 상대 주소 그대로(판정 표가 본문에서 링크를 읽는다 — B-73) */
export function mailLink(audience: "shop" | "admin", path: string): string {
  if (!origins) {
    const c = loadConfig()
    origins = { shop: c.webOrigin ?? "", admin: c.adminOrigin ?? "" }
  }
  return `${origins[audience]}${path}`
}

// ── 보내기 ─────────────────────────────────────────────

/** 보내는 쪽에 넘기는 한 통 */
export type OutMail = { id: string; to: string; subject: string; body: string }
/** 보내기 결과 — 실패면 오류 이름만(받는 주소 · 본문 없음). permanent면 다시 보내지 않는다 */
export type SendResult =
  { ok: true } | { ok: false; error: string; permanent: boolean }
export type MailSender = (mail: OutMail) => Promise<SendResult>

/** 한 통의 시도 상한 — 넘으면 그만둔다(1 · 2 · 4 … 60분 간격 — 약 3시간) */
export const MAIL_TRIES = 8
/** 한 번에 붙잡는 통 수 */
export const MAIL_BATCH = 20
/** 한 통 보내기 시간 제한 */
export const MAIL_TIMEOUT_MS = 30_000
/** 붙잡는 시간 — 보내는 동안 다른 프로세스가 같은 줄을 집지 않게(시간 제한보다 길게) */
const LEASE_MS = 2 * 60_000
/** n번째 실패 뒤 기다림 — 1 · 2 · 4 … 분, 최대 60분 */
export const retryDelayMs = (attempts: number) =>
  Math.min(60, 2 ** (attempts - 1)) * 60_000

/** 링크 토큰 가리기(R-05) — 보냈거나 그만둔 메일의 본문에 쓸 수 있는 토큰이 남지 않게 */
export const maskTokens = (body: string) =>
  body.replace(/token=[\w-]+/g, "token=***")

/** 보내지 않는 받는 주소 — 예시 · 시험용으로 남겨 둔 도메인(RFC 2606 · RFC 6761). 시드 견본 계정(…@example.com)으로 실제 메일이 나가 하루 한도를 쓰지 않게 */
export function isReservedAddress(to: string): boolean {
  const domain = (to.split("@").pop() ?? "").toLowerCase()
  const tld = domain.split(".").pop() ?? ""
  return (
    ["test", "example", "invalid", "localhost"].includes(tld) ||
    ["example.com", "example.net", "example.org"].some(
      (d) => domain === d || domain.endsWith(`.${d}`)
    )
  )
}

/** 보낼 차례인 메일을 붙잡아 보낸다 — 붙잡은 수 · 보냄 · 다시 · 그만둠 · 건너뜀(남겨 둔 도메인) */
export async function deliverMails(
  sql: Sql,
  send: MailSender,
  limit = MAIL_BATCH
): Promise<{
  claimed: number
  sent: number
  retry: number
  failed: number
  skipped: number
}> {
  const claimed = await sql<
    {
      id: string
      to_addr: string
      subject: string
      body: string
      attempts: number
    }[]
  >`update mail_outbox
    set attempts = attempts + 1,
        next_try_at = now() + ${LEASE_MS} * interval '1 millisecond'
    where id in (
      select id from mail_outbox where status = 'pending' and next_try_at <= now()
      order by id limit ${limit} for update skip locked)
    returning id::text as id, to_addr, subject, body, attempts`
  claimed.sort((a, b) => Number(a.id) - Number(b.id))
  const n = {
    claimed: claimed.length,
    sent: 0,
    retry: 0,
    failed: 0,
    skipped: 0,
  }
  for (const m of claimed) {
    if (isReservedAddress(m.to_addr)) {
      await sql`update mail_outbox set status = 'skipped',
        body = ${maskTokens(m.body)}, last_error = 'reserved_domain' where id = ${m.id}::bigint`
      n.skipped++
      continue
    }
    let r: SendResult
    try {
      r = await send({
        id: m.id,
        to: m.to_addr,
        subject: m.subject,
        body: m.body,
      })
    } catch (error) {
      r = {
        ok: false,
        error: error instanceof Error ? error.name : "Error",
        permanent: false,
      }
    }
    if (r.ok) {
      await sql`update mail_outbox set status = 'sent', delivered_at = now(),
        body = ${maskTokens(m.body)}, last_error = null where id = ${m.id}::bigint`
      n.sent++
    } else if (r.permanent || m.attempts >= MAIL_TRIES) {
      await sql`update mail_outbox set status = 'failed',
        body = ${maskTokens(m.body)}, last_error = ${r.error} where id = ${m.id}::bigint`
      n.failed++
      logLine(
        "ERROR",
        `메일 발송 그만둠 — 메일 ${m.id} · ${r.error} · 시도 ${m.attempts}`
      )
      reportError(new Error(`메일 발송 그만둠 — ${r.error}`))
    } else {
      await sql`update mail_outbox set last_error = ${r.error},
        next_try_at = now() + ${retryDelayMs(m.attempts)} * interval '1 millisecond'
        where id = ${m.id}::bigint`
      n.retry++
      logLine(
        "WARNING",
        `메일 발송 실패 — 메일 ${m.id} · ${r.error} · 시도 ${m.attempts} · ${retryDelayMs(m.attempts) / 60_000}분 뒤 다시`
      )
    }
  }
  return n
}

/** Apps Script 웹 앱(deploy/apps-script/Code.gs doPost)에 한 통 — 본문 JSON에 공유 비밀. 웹 앱은 늘 200이라 결과는 본문 ok · error로 본다.
 *  …/exec는 script.googleusercontent.com으로 넘겨 보낸다(따라간다 — 302 뒤 GET이 응답 JSON) */
export function appsScriptSender(
  url: string,
  secret: string,
  f: typeof fetch = fetch
): MailSender {
  return async (mail) => {
    let res: Response
    try {
      res = await f(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, ...mail }),
        redirect: "follow",
        signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
      })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.name : "fetch_failed",
        permanent: false,
      }
    }
    if (!res.ok)
      return { ok: false, error: `http_${res.status}`, permanent: false }
    let body: { ok?: unknown; error?: unknown }
    try {
      body = JSON.parse(await res.text()) as typeof body
    } catch {
      // 로그인 쪽 HTML 등 — 웹 앱 접근이 「모든 사용자」가 아니거나 주소가 틀림
      return { ok: false, error: "not_json", permanent: false }
    }
    if (body?.ok === true) return { ok: true }
    const error =
      typeof body?.error === "string" ? body.error.slice(0, 40) : "unknown"
    // bad_request는 이 메일 자체가 받을 수 없는 것 — 다시 보내도 같다
    return { ok: false, error, permanent: error === "bad_request" }
  }
}

let sender: MailSender | null | undefined
let running: Promise<void> | null = null
let again = false

/** 설정대로 만든 보내는 쪽 — 발송 수단이 없거나 검토 모드 · 데모 모드면 null(쌓기만).
 *  데모(1.14.0 · 결정 5 「메일 끔」)는 MAIL_URL이 있어도 밖으로 보내지 않는다 — 체험 계정 · 새 가입의 주소로 실제 메일이 나가지 않게(발송 큐에는 쌓이고 정각 되돌림이 비운다) */
function currentSender(): MailSender | null {
  if (sender === undefined) {
    const c = loadConfig()
    sender =
      c.mailUrl && c.mailSecret && !c.reviewMode && !c.demoMode
        ? appsScriptSender(c.mailUrl, c.mailSecret)
        : null
  }
  return sender
}

/** 시험이 보내는 쪽을 바꿔 끼운다 — undefined면 설정대로 다시 */
export function setMailSender(s: MailSender | null | undefined) {
  sender = s
}

/** 지금 보낼 차례인 메일을 보낸다 — 프로세스 안에서 한 번에 하나(돌고 있으면 끝난 뒤 한 번 더). 기다릴 수 있다(예약 작업) · 기다리지 않아도 된다(응답 뒤) */
export function kickMail(sql: Sql): Promise<void> {
  const send = currentSender()
  if (!send) return Promise.resolve()
  if (running) {
    again = true
    return running
  }
  running = (async () => {
    let more = true
    while (more) {
      again = false
      const r = await deliverMails(sql, send)
      if (r.sent || r.retry || r.failed)
        logLine(
          r.failed ? "ERROR" : r.retry ? "WARNING" : "INFO",
          `메일 발송 — 보냄 ${r.sent} · 다시 ${r.retry} · 그만둠 ${r.failed}`
        )
      more = again || r.claimed === MAIL_BATCH
    }
  })()
    .catch((error: unknown) => {
      logLine(
        "ERROR",
        `메일 발송 실패 — ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
      )
      reportError(error)
    })
    .finally(() => {
      running = null
    })
  return running
}

/** 보내는 중인 것이 끝날 때까지(종료 · 시험) */
export const mailIdle = (): Promise<void> => running ?? Promise.resolve()
