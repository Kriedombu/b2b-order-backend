// 담당자 동작의 효과 — 어드민 연산(offerQuote · confirmTransfer · updateOrderStatus · decideSignup)과 사용자 웹 시험 약속(/review/staff/*)이 같이 쓴다
// 같은 칸 · 같은 규칙(어드민 CC-12): 바꾸는 칸 · 이력 · 재고 · 결제 · 메일은 여기 한 곳. 들어온 본문 검사 · 거절 문구 · 응답 꼴 · 감사 기록은 부르는 쪽(표면마다 다르다)
// 부르는 쪽이 대상 줄을 잠그고(주문 · 견적 · 계정) 전이를 판정한 뒤 부른다 — 여기서는 판정하지 않는다
import { logLine } from "./log.ts"
import { PgCancelError, cancelOutcome, cancelPayment } from "./pg.ts"
import { reportError } from "./sentry.ts"
import { CARRIERS } from "./seed.ts"
import type { Account, Db, Order } from "./shop/data.ts"
import { loadProducts } from "./shop/data.ts"
import { noticeTo, sendMail } from "./shop/mail.ts"
import { mailOrder, move, restock, note } from "./shop/orders.ts"
import { maskAccountNumber } from "./shop/rules.ts"
import {
  cancelRequestDoneMail,
  cardPaidMail,
  quoteOfferedMail,
  refundedMail,
  shippedMail,
  signupApprovedMail,
  signupRejectedMail,
  staffCanceledMail,
  transferConfirmedMail,
  transferUndoneMail,
} from "./mail-copy.ts"

/** 카드 결제 전액 취소 — 결과를 넷으로 가른다(src/pg.ts cancelOutcome). 성공이면 돌아오고, 받지 않음 · 답하지 않음은 PgCancelError(트랜잭션째 되돌림 —
 *  부르는 쪽이 재전송 기록 바깥에서 409 PG_CANCEL_FAILED · 502 PG_UNAVAILABLE), 우리 설정 잘못은 그냥 던진다(500). 토스 코드 · 문구는 운영 로그에만 */
export async function cancelCard(
  o: Order,
  payKey: string,
  reason: string,
  idempotencyKey: string
) {
  const pg = await cancelPayment(payKey, reason, idempotencyKey)
  const out = cancelOutcome(pg)
  if (out.kind === "ok") return
  const raw = pg.ok ? "" : `${pg.status} ${pg.code} · ${pg.message}`
  const log = `PG 취소 ${out.kind} — 주문 ${o.id} · ${reason} · ${raw}`
  if (out.kind === "setup") throw new Error(log)
  const order = { status: o.status, paymentStatus: o.payment.status }
  if (out.kind === "refused") {
    logLine("WARNING", log)
    throw new PgCancelError("refused", out.reason, order, log)
  }
  // 답하지 않음 — 결제 대행사 쪽 장애일 수 있어 오류 추적에도 보낸다
  logLine("ERROR", log)
  reportError(new Error(log))
  throw new PgCancelError("unavailable", "", order, log)
}

/** 가입 승인 — 등급 · 판매 가능 상품 전부 · 메일 */
export async function approveSignup(
  tx: Db,
  a: { id: string; email: string; manager?: { email: string } | null },
  gradeId: string,
  now: number
) {
  await tx`update accounts set status = 'approved', grade_id = ${gradeId}, reject_reason = null,
    offer_all = true, offer_except = '{}', offer_categories = '{}' where id = ${a.id}`
  const mail = signupApprovedMail()
  await sendMail(tx, noticeTo(a), mail.subject, mail.body, now)
}

/** 가입 반려 — 사유(거래처가 가입 상태 화면에서 그대로 읽는다) · 메일 */
export async function rejectSignup(
  tx: Db,
  a: { id: string; email: string; manager?: { email: string } | null },
  reason: string,
  now: number
) {
  await tx`update accounts set status = 'rejected', reject_reason = ${reason} where id = ${a.id}`
  const mail = signupRejectedMail(reason)
  await sendMail(tx, noticeTo(a), mail.subject, mail.body, now)
}

/** 견적서 보내기 — 줄마다 견적 단가 · 유효기한 · offered · 보낸 이력(offers — 어드민 상세) · 메일 */
export async function offerQuote(
  tx: Db,
  q: { id: string; number: string; email: string },
  prices: Map<string, number>,
  until: number,
  sentBy: string,
  now: number,
  reply: string | null
) {
  for (const [productId, price] of prices)
    await tx`update quote_lines set quoted_pack_price = ${price} where quote_id = ${q.id} and product_id = ${productId}`
  const offer = {
    sentAt: new Date(now).toISOString(),
    sentBy,
    validUntil: new Date(until).toISOString(),
    // 그 판과 함께 보낸 답(1.11.0 · 나 — 거래처 · 어드민 차수 기록)
    reply,
    lines: [...prices].map(([productId, quotedPackPrice]) => ({
      productId,
      quotedPackPrice,
    })),
  }
  await tx`update quotes set valid_until = ${new Date(until)}, status = 'offered',
    offers = offers || ${tx.json([offer])}::jsonb where id = ${q.id}`
  const mail = quoteOfferedMail(q.number, new Date(until).toISOString())
  await sendMail(tx, q.email, mail.subject, mail.body, now)
}

/** 무통장 입금 확인 — 결제 paid · paidAt · 주문 paid · 이력 · 메일 */
export async function confirmTransfer(
  tx: Db,
  o: Order,
  acc: Account,
  now: number
) {
  await tx`update orders set pay_status = 'paid', paid_at = ${new Date(now)}, fail_reason = null where id = ${o.id}`
  await move(tx, o.id, "paid", now)
  await mailOrder(tx, acc, transferConfirmedMail(o.number, o.totals.total), now)
}

/** 카드 결제를 결제 대행사 승인대로 맞춤(1.8.0 B06 — 담당자 카드 결제 확인 · 입금 기한 작업) — 결제 paid · paidAt = 승인 시각 · 결제 키 · 주문 paid · 이력 · 메일.
 *  부르는 쪽이 주문 줄을 잠그고 카드 · 입금 대기 · 승인 금액 = 주문 합계를 판정한 뒤 부른다 */
export async function confirmCardApproval(
  tx: Db,
  o: Order,
  acc: Account,
  approved: {
    paymentKey: string | null
    approvedAt: string
    receiptUrl?: string | null
  },
  now: number
) {
  await tx`update orders set pay_status = 'paid', paid_at = ${new Date(approved.approvedAt)},
    fail_reason = null, pay_key = ${approved.paymentKey ?? o.payKey},
    receipt_url = ${approved.receiptUrl ?? null} where id = ${o.id}`
  await move(tx, o.id, "paid", now)
  await mailOrder(
    tx,
    acc,
    cardPaidMail(o.number, o.totals.total, "confirmed"),
    now
  )
}

/**
 * 담당자 주문 취소의 효과(1.8.0 Q09 — adminCancelOrder) — 부르는 쪽이 주문 줄을 잠그고 전이 · 칸 · 결제 대행사(조회 · 전액 취소)를 끝낸 뒤 부른다.
 * 주문 canceled · 이력 · 재고 되돌림(A27) · 결제(무통장 결제 완료 → 환불 대기 · 그 밖 → 취소) · claim(requestedBy staff · 사유 · 환불 계좌) · 메일(사유 포함).
 * cardRefunded: 결제 대행사에서 카드 결제를 취소했나(결제 완료 · 승인 유실) — 메일 한 문장. 감사 기록용 글을 돌려준다
 */
export async function cancelByStaff(
  tx: Db,
  o: Order,
  acc: Account,
  claim: {
    reason: string
    refundAccount: { bank: string; number: string; holder: string } | null
  },
  cardRefunded: boolean,
  now: number,
  /** 처리한 관리자 이름(1.10.0 · R18 — 결제 뒤 카드 취소 · 무통장 환불의 처리자) */
  by: string | null = null
): Promise<string[]> {
  const transferPaid =
    o.payment.method === "transfer" && o.payment.status === "paid"
  const pay = transferPaid ? "refund_pending" : "canceled"
  await move(tx, o.id, "canceled", now)
  await loadProducts(
    tx,
    o.lines.map((l) => l.productId),
    { lock: true }
  )
  await restock(tx, o)
  // 카드 결제 완료를 취소하면 그날 환불(MA14 — 순매출에서 뺀다) · 승인 유실 결제는 우리 장부에 결제된 적이 없어 넣지 않는다(paid_at 없음)
  const cardPaid = o.payment.method === "card" && o.payment.paidAt !== null
  await tx`update orders set pay_status = ${pay},
    refunded_at = ${cardPaid ? new Date(now) : null}, refunded_by = ${cardPaid ? by : null},
    claim_kind = 'cancel', claim_reason = ${claim.reason},
    claim_refund_account = ${claim.refundAccount ? tx.json(claim.refundAccount) : null},
    claim_requested_at = ${new Date(now)}, claim_by = 'staff'
    where id = ${o.id}`
  // 담당자 취소도 요청 기록에 — 곧바로 끝난 요청(1.10.0)
  await tx`insert into order_claims (order_id, kind, reason, refund_account, requested_at, requested_by, prev_status,
      outcome, outcome_at, outcome_by)
    values (${o.id}, 'cancel', ${claim.reason}, ${claim.refundAccount ? tx.json(claim.refundAccount) : null},
      ${new Date(now)}, 'staff', ${o.status}, 'done', ${new Date(now)}, ${by})`
  await mailOrder(
    tx,
    acc,
    staffCanceledMail(
      o.number,
      claim.reason,
      transferPaid ? "transfer" : cardRefunded ? "card" : null
    ),
    now
  )
  return [`재고 되돌림`, `결제 ${transferPaid ? "환불 대기" : "취소"}`]
}

export type Advance =
  | "preparing"
  | "shipped"
  | "canceled"
  | "returned"
  | "refunded"
  | "paid"
  | "awaiting_payment"

/**
 * 주문 상태 넘기기(상태 전이표 A41 — 판정은 부르는 쪽) — 바뀐 것을 감사 기록용 글로 돌려준다
 *  - refunded: 주문 상태는 그대로 · 결제만 환불 완료(A12 · A31) · 처리한 때 refunded_at(MA14 — 순매출은 그날 뺀다) · 카드는 PG 취소(W6 H-5 — 받지 않음 · 답하지 않음은 PgCancelError)
 *  - shipped: 송장 · 출고 시각 · 메일 / awaiting_payment: 입금 확인 되돌리기(입금 대기 — 무통장만 · 입금 시각 지움 · 메일)
 *  - canceled: 카드 결제는 PG 취소(받지 않음 · 답하지 않음이면 PgCancelError를 던진다 — 부르는 쪽이 409 · 502 · 아무것도 바뀌지 않는다 · 계약 1.3.0) · 재고 되돌림(A27) · 카드 취소 · 무통장 환불 대기 · 메일
 *  - returned: 결제 환불 대기(A31 — 돌아온 상품의 재고는 담당자가 검수 뒤 따로)
 */
export async function advanceOrder(
  tx: Db,
  o: Order,
  acc: Account,
  to: Advance,
  shipment: { carrier: string; trackingNo: string } | null,
  now: number,
  /** 처리한 관리자 이름(1.10.0 · R18) */
  by: string | null = null
): Promise<string[]> {
  const said: string[] = []
  if (to === "refunded") {
    // 카드 결제의 환불(반품 완료 뒤 — 원문 「카드 결제 취소」 · W6 H-5)은 PG 취소로 돈을 돌려준다 — 받지 않음 · 답하지 않음이면 취소 완료와 같은 409 · 502(아무것도 바뀌지 않는다).
    // 결제 대행사에서 먼저 취소했으면 「이미 취소」라 성공으로 본다. 무통장은 담당자가 환불 계좌로 이체한 뒤 누른다(A12 · A31). 결제 키가 없는 카드 결제(시드 · 시험 결제)는 PG를 부르지 않는다
    if (o.payment.method === "card" && o.payKey)
      await cancelCard(o, o.payKey, "반품 환불", `refund-${o.id}`)
    // 환불을 마치면 저장한 환불 계좌 번호도 가린다(1.8.0 B09 · 결정 R05 — 되돌릴 수 없다 · 은행 · 예금주 · 끝 4자리는 남겨 「어디로 환불했는지」를 보인다)
    const refund = o.claim?.refundAccount
    await tx`update orders set pay_status = 'refunded', refunded_at = ${new Date(now)}, refunded_by = ${by},
      claim_refund_account = ${refund ? tx.json({ ...refund, number: maskAccountNumber(refund.number) }) : null}
      where id = ${o.id}`
    // 이력에 환불 한 줄(1.10.0 · 마-11 — 주문 상태는 그대로)
    await note(tx, o.id, o.status, "refunded", now)
    await mailOrder(tx, acc, refundedMail(o.number, o.totals.total), now)
    return said
  }
  if (to === "shipped" && shipment) {
    const { carrier, trackingNo } = shipment
    await tx`update orders set ship_carrier = ${carrier}, ship_tracking_no = ${trackingNo}, ship_tracking_url = ${CARRIERS[carrier]!},
      shipped_at = ${new Date(now)} where id = ${o.id}`
    said.push(`송장 ${carrier} ${trackingNo}`)
    await mailOrder(tx, acc, shippedMail(o.number, carrier, trackingNo), now)
  }
  if (to === "awaiting_payment") {
    await tx`update orders set pay_status = 'pending', paid_at = null where id = ${o.id}`
    said.push("결제 완료 → 입금 대기")
    await mailOrder(tx, acc, transferUndoneMail(o.number), now)
  }
  const card = o.payment.method === "card"
  if (to === "canceled" && card && o.payment.status === "paid" && o.payKey) {
    // 결제 키가 없는 카드 결제(시드 · 시험 결제)는 PG를 부르지 않는다
    await cancelCard(o, o.payKey, "취소 요청 처리", `cancel-${o.id}`)
  }
  await move(tx, o.id, to, now)
  // 열린 요청을 끝냄(1.10.0 — 취소 요청 → 취소 · 반품 요청 → 반품 완료)
  if (to === "canceled" || to === "returned")
    await tx`update order_claims set outcome = 'done', outcome_at = ${new Date(now)}, outcome_by = ${by}
      where order_id = ${o.id} and outcome is null`
  if (to === "canceled") {
    await loadProducts(
      tx,
      o.lines.map((l) => l.productId),
      { lock: true }
    )
    await restock(tx, o)
    await tx`update orders set pay_status = ${card ? "canceled" : "refund_pending"},
      refunded_at = ${card && o.payment.paidAt ? new Date(now) : null},
      refunded_by = ${card && o.payment.paidAt ? by : null} where id = ${o.id}`
    said.push(`재고 되돌림 · 결제 ${card ? "취소" : "환불 대기"}`)
    await mailOrder(tx, acc, cancelRequestDoneMail(o.number), now)
  }
  if (to === "returned") {
    await tx`update orders set pay_status = 'refund_pending' where id = ${o.id}`
    said.push("결제 환불 대기")
  }
  return said
}
