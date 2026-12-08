// 입금 기한 작업(R26 · A27 · A40 · UW-08) — 결제 기한이 지난 입금 대기 주문(무통장 · 카드 미결제 모두)을 자동 취소하고 재고를 되돌리고 메일을 쌓는다
// 일반 실행은 5분마다(startExpireJob — src/server.ts) · 검토 모드는 시험 약속 testRunExpireJob으로만(시계를 옮기는 판정 표가 「작업이 돌기 전 틈」을 재기 때문)
// 백엔드가 여럿 떠도 한 번에 하나만 돈다 — 트랜잭션 권고 잠금(pg_try_advisory_xact_lock — 잡지 못하면 이번 차례는 건너뜀)
// 주문 줄을 잠그고 다시 본다 — 거래처 바로 취소 · 담당자 입금 확인과 함께 와도 하나만(브라우저 점검 8)
// 카드 주문은 취소 전에 결제 대행사에 조회한다(계약 1.8.0 B06 · 결정 12-3) — 결제창에서 승인됐는데 확인 요청이 서버에 닿지 않은(승인 유실) 주문을
//   취소하면 돈만 결제 대행사에 남는다. 승인됨 · 금액 같음 → 결제 완료로 맞춤(취소하지 않음) · 승인 없음 → 자동 취소 ·
//   조회 실패 · 금액 다름 → 이번 차례는 건너뜀(운영 로그 ERROR · 오류 추적 — 다음 차례 · 금액 다름은 사람이 「주문 취소」로).
//   조회는 주문 줄만 잠근 채 하고(상품 줄은 그 뒤 — 주문 제출을 결제 대행사 응답 동안 세우지 않는다), 한 번 답하지 않으면 이번 차례의 남은 카드 조회는 건너뛴다(잠금을 오래 쥐지 않게)
//   결제 키가 없으면(pgReady 거짓 — 로컬 · 판정 표) 우리 서버로 승인이 날 수 없으니 전과 같이 취소한다
import type { Sql } from "postgres"

import { iso, nowMs } from "../clock.ts"
import { logLine } from "../log.ts"
import { lookupByOrderId, pgReady } from "../pg.ts"
import { reportError } from "../sentry.ts"
import { confirmCardApproval } from "../staff.ts"
import { type Order, loadAccount, loadOrders, loadProducts } from "./data.ts"
import { kickMail } from "./mail.ts"
import { move, restock } from "./orders.ts"
import { autoCanceledMail } from "../mail-copy.ts"

/** 이 작업 전용 권고 잠금 열쇠(마이그레이션 72_001과 다른 수) */
const LOCK_KEY = 72_101
export const EXPIRE_EVERY_MS = 5 * 60_000

/** 지금 한 번 — 취소한 주문 수. 다른 백엔드가 돌고 있으면 0 */
export async function expireTransfers(sql: Sql): Promise<number> {
  return sql.begin(async (tx) => {
    const [got] = await tx<{ ok: boolean }[]>`
      select pg_try_advisory_xact_lock(${LOCK_KEY}::bigint) as ok`
    if (!got?.ok) return 0
    const now = await nowMs(tx)
    const due = await loadOrders(
      tx,
      tx`status = 'awaiting_payment' and pay_deadline < ${new Date(now)}`,
      { lock: true }
    )
    // 목과 같은 차례(번호 순 — 목 데이터 순서 · 새 주문 순)
    due.sort((a, b) => seqOf(a.id) - seqOf(b.id))
    // 카드 — 결제 대행사 조회(1.8.0 B06 · 결정 12-3)
    const cancel: Order[] = []
    let pgDown = false
    for (const o of due) {
      if (o.payment.method !== "card" || !pgReady()) {
        cancel.push(o)
        continue
      }
      if (pgDown) continue
      const pg = await lookupByOrderId(o.number)
      if (pg.kind === "none") {
        cancel.push(o)
        continue
      }
      if (pg.kind === "approved" && pg.amount === o.totals.total) {
        await confirmCardApproval(
          tx,
          o,
          (await loadAccount(tx, o.accountId))!,
          pg,
          now
        )
        logLine(
          "WARNING",
          `입금 기한 작업 — 카드 승인을 결제 대행사에서 확인해 결제 완료로 맞춤(승인 유실) · 주문 ${o.id}`
        )
        continue
      }
      const why =
        pg.kind === "approved"
          ? `승인 금액 ${pg.amount} ≠ 주문 합계 ${o.totals.total} — 사람 확인(「주문 취소」)`
          : `조회 ${pg.kind} · ${pg.log} — 다음 차례`
      if (pg.kind === "unavailable") pgDown = true
      const log = `입금 기한 작업 — 카드 주문 ${o.id}을 취소하지 않고 남김 · ${why}`
      logLine("ERROR", log)
      reportError(new Error(log))
    }
    await loadProducts(
      tx,
      [...new Set(cancel.flatMap((o) => o.lines.map((l) => l.productId)))],
      { lock: true }
    )
    for (const o of cancel) {
      await move(tx, o.id, "auto_canceled", now)
      await tx`update orders set pay_status = 'canceled' where id = ${o.id}`
      await restock(tx, o)
      const [acc] = await tx<{ email: string }[]>`
        select coalesce(nullif(manager_email, ''), email) as email from accounts where id = ${o.accountId}`
      const mail = autoCanceledMail(o.number, String(o.payment.deadline))
      await tx`insert into mail_outbox (to_addr, subject, body, sent_at) values (
        ${acc!.email}, ${mail.subject}, ${mail.body}, ${new Date(now)})`
    }
    return cancel.length
  })
}

const seqOf = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0)

/** 한 번 돌리고 운영 로그 한 줄(취소가 있을 때만) — 주기 실행과 예약 작업 주소(POST /jobs/expire — src/app.ts)가 함께 쓴다.
 *  끝에 보낼 차례인 메일을 보낸다 — 방금 쌓은 취소 메일과, 응답 뒤 보내기에서 놓치거나 실패해 다시 보낼 차례가 된 메일(src/shop/mail.ts) */
export async function expireOnce(sql: Sql): Promise<number> {
  const n = await expireTransfers(sql)
  if (n)
    logLine("INFO", `입금 기한 작업 — 자동 취소 ${n}건(${iso(Date.now())})`)
  await kickMail(sql)
  return n
}

/** 주기 실행 — 시작하자마자 한 번, 그 뒤 5분마다. 끝낼 때 stop()을 부른다 */
export function startExpireJob(sql: Sql, every = EXPIRE_EVERY_MS) {
  let running: Promise<void> | null = null
  const tick = () => {
    running ??= expireOnce(sql)
      .then(() => {})
      .catch((error: unknown) => {
        logLine(
          "ERROR",
          `입금 기한 작업 실패 — ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        )
        reportError(error)
      })
      .finally(() => {
        running = null
      })
  }
  tick()
  const timer = setInterval(tick, every)
  return async () => {
    clearInterval(timer)
    await running
  }
}

/** 보낸 메일(시험 약속 testListMails) — 쌓인 차례대로 */
export async function listMails(sql: Sql) {
  const rows = await sql<
    { to_addr: string; subject: string; body: string; sent_at: Date }[]
  >`select to_addr, subject, body, sent_at from mail_outbox where audience = 'shop' order by id`
  return rows.map((m) => ({
    to: m.to_addr,
    subject: m.subject,
    body: m.body,
    sentAt: m.sent_at.toISOString(),
  }))
}
