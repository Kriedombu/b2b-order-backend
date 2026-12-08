// 카드 PG — 토스페이먼츠(판정 #3 · docs/PG-선택지.md). 서버에서 승인 · 취소 · 조회(1.8.0 B06)를 부른다(결제창은 사용자 웹)
// 인증: 「시크릿 키 뒤에 `:`을 추가하고 base64로 인코딩」 Basic(docs.tosspayments.com/reference/using-api/authorization) · 멱등 키 머리글 Idempotency-Key(15일)
// 오류 응답은 { code, message }(2026-10-25 실측 — 없는 결제 키로 승인 404 NOT_FOUND_PAYMENT_SESSION · 틀린 키 401 UNAUTHORIZED_KEY)
// 키는 환경 변수 TOSS_SECRET_KEY(test_sk_… — 커밋 안 함). 시험은 TOSS_API_BASE로 가짜 서버를 가리킨다
import { loadConfig } from "./config.ts"

export type PgResult =
  | { ok: true; data: unknown }
  | { ok: false; status: number; code: string; message: string }

let conf: { key: string | null; base: string } | null = null
const settings = () => {
  conf ??= (() => {
    const c = loadConfig()
    return { key: c.tossSecretKey, base: c.tossApiBase }
  })()
  return conf
}

/** 키가 있는가 — 없으면 카드 승인 · PG 취소를 할 수 없다 */
export const pgReady = () => settings().key !== null

/** body가 null이면 GET(조회 — 본문 · 멱등 키 없음), 아니면 POST */
async function call(
  path: string,
  body: object | null,
  idempotencyKey: string | null
): Promise<PgResult> {
  const { key, base } = settings()
  if (!key)
    return {
      ok: false,
      status: 0,
      code: "PG_NOT_CONFIGURED",
      message: "결제 연동 키가 없습니다(TOSS_SECRET_KEY).",
    }
  try {
    const res = await fetch(base + path, {
      method: body === null ? "GET" : "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`,
        ...(body === null ? {} : { "content-type": "application/json" }),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    })
    const data = (await res.json().catch(() => null)) as {
      code?: string
      message?: string
    } | null
    if (res.ok) return { ok: true, data }
    return {
      ok: false,
      status: res.status,
      code: data?.code ?? `HTTP_${res.status}`,
      message: data?.message ?? "결제사가 요청을 처리하지 못했습니다.",
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      code: "NETWORK",
      message: `결제사에 닿지 못했습니다(${error instanceof Error ? error.name : "오류"}).`,
    }
  }
}

/** 결제 승인 — orderId는 주문 번호(6~64자 · 영문 숫자 - _ — 토스 문서) */
export const confirmPayment = (
  paymentKey: string,
  orderId: string,
  amount: number
) =>
  call(
    "/v1/payments/confirm",
    { paymentKey, orderId, amount },
    `confirm-${paymentKey}`
  )

/** 결제 취소(전액) — 같은 주문의 취소는 같은 멱등 키(두 번 눌러도 한 번) */
export const cancelPayment = (
  paymentKey: string,
  reason: string,
  idempotencyKey: string
) =>
  call(
    `/v1/payments/${encodeURIComponent(paymentKey)}/cancel`,
    { cancelReason: reason },
    idempotencyKey
  )

// ── 취소 결과 가르기(W6 H-1 · 계약 1.3.0) — 토스 「코어 API 별 에러 › 결제 취소」(docs.tosspayments.com/reference/error-codes · 2026-10-26 확인) ──
// 성공: 2xx · 이미 취소 · 이미 환불(ALREADY_* — 결제 대행사에서 먼저 취소했어도 돈은 돌아갔다)
// 답하지 않음(결과를 모름 · 다시 눌러도 같은 멱등 키라 두 번 취소되지 않음 — 토스 「멱등키」 15일): 닿지 못함 · 시간 초과 · 5xx · 「잠시 후 다시」인 400 · 403 · 처리 중 409
// 우리 설정 잘못: 키 없음 · 틀린 키 — 담당자가 고칠 수 없다(500 · 운영 로그 ERROR)
// 그 밖: 결제 대행사가 받지 않음(409) — 사유는 아래 우리 문구로(토스 문구 · 코드는 운영 로그에만 — 검수 1-2)
const ALREADY = new Set(["ALREADY_CANCELED_PAYMENT", "ALREADY_REFUND_PAYMENT"])
const RETRY = new Set([
  "PROVIDER_ERROR",
  "FORBIDDEN_CONSECUTIVE_REQUEST",
  "IDEMPOTENT_REQUEST_PROCESSING",
  "NOT_AVAILABLE_BANK",
])
const OUR_SETUP = new Set([
  "PG_NOT_CONFIGURED",
  "UNAUTHORIZED_KEY",
  "INCORRECT_BASIC_AUTH_FORMAT",
])
/** 결제 대행사가 받지 않은 사유 — 담당자가 읽는 말(토스 코드 → 우리 문구) */
const REFUSAL_REASON: Record<string, string> = {
  EXCEED_MAX_REFUND_DUE: "환불할 수 있는 기간이 지났습니다",
  NOT_CANCELABLE_PAYMENT: "취소할 수 없는 결제입니다",
  NOT_CANCELABLE_AMOUNT: "취소할 수 없는 금액입니다",
  NOT_FOUND_PAYMENT: "결제 대행사에 이 결제가 없습니다",
  REFUND_REJECTED: "카드사가 환불을 거절했습니다",
  EXCEED_CANCEL_LIMIT: "취소 한도 금액을 넘었습니다",
  NOT_CANCELABLE_PAYMENT_FOR_DORMANT_USER:
    "휴면 처리된 회원의 결제라 취소할 수 없습니다",
}
const REFUSAL_DEFAULT = "결제 대행사가 이 취소를 받지 않았습니다"

export type CancelOutcome =
  | { kind: "ok" }
  | { kind: "refused"; reason: string }
  | { kind: "unavailable" }
  | { kind: "setup" }

/** 우리 설정 잘못(키 없음 · 틀린 키)인가 — 승인 · 취소 모두 결제 실패 · 거절로 적지 않고 오류로 올린다(운영 로그 ERROR) */
export const isSetupFault = (r: PgResult) => !r.ok && OUR_SETUP.has(r.code)

export function cancelOutcome(r: PgResult): CancelOutcome {
  if (r.ok || ALREADY.has(r.code)) return { kind: "ok" }
  if (isSetupFault(r)) return { kind: "setup" }
  if (r.status === 0 || r.status >= 500 || RETRY.has(r.code))
    return { kind: "unavailable" }
  return { kind: "refused", reason: REFUSAL_REASON[r.code] ?? REFUSAL_DEFAULT }
}

/** 카드 취소를 결제 대행사가 받지 않았거나(refused) 답하지 않음(unavailable) — 부르는 쪽이 재전송 기록 바깥에서 409 · 502로 바꾼다(트랜잭션은 되돌아간다) */
export class PgCancelError extends Error {
  readonly kind: "refused" | "unavailable"
  readonly reason: string
  readonly orderStatus: string
  readonly paymentStatus: string
  constructor(
    kind: "refused" | "unavailable",
    reason: string,
    order: { status: string; paymentStatus: string },
    log: string
  ) {
    super(log)
    this.kind = kind
    this.reason = reason
    this.orderStatus = order.status
    this.paymentStatus = order.paymentStatus
  }
}

// ── 결제 조회(1.8.0 B06 — 카드 결제 확인 · 자동 취소 · 바로 취소 · 담당자 취소 앞) ──
// 토스페이먼츠 문서(2026-11-08 확인 — 계약 1.8.0):
//   「GET /v1/payments/orders/{orderId} — 승인된 결제를 orderId로 조회합니다.」(docs.tosspayments.com/reference#orderid로-결제-조회)
//   같은 곳 「주문서형, 결제창형 연동 시크릿 키(test_gsk, live_gsk)로는 호출할 수 없습니다. API 개별 연동 시크릿 키(test_sk, live_sk)를 사용해 주십시오.」
//   Payment.status — DONE 「인증된 결제수단으로 요청한 결제가 승인된 상태」 · READY · IN_PROGRESS · ABORTED · EXPIRED · CANCELED · PARTIAL_CANCELED 등
//   칸 totalAmount 「총 결제 금액 … 최초에 결제된 결제 금액으로 유지」 · approvedAt 「결제 승인이 일어난 날짜와 시간」 · 없음은 404 NOT_FOUND_PAYMENT
// 확인 필요(문서에서 찾지 못함 — 추측하지 않는다):
//   ① 승인 전 결제(READY · IN_PROGRESS · ABORTED · EXPIRED)가 이 조회에서 그 상태로 오는지 404로 오는지 — 둘 다 「승인 없음」(none)으로 같게 다룬다
//   ② 같은 주문 번호로 결제를 두 번 시도했을 때(실패 뒤 다시 결제) 이 조회가 어느 결제를 주는지
//   ③ 운영 키(live_)가 API 개별 연동 키인지 — 아니면 이 조회가 거절된다(우리 설정 잘못 setup으로 갈린다)
export type PgLookup =
  | {
      kind: "approved"
      /** 결제 키(취소에 쓴다) — 검토 상태 흉내는 null */
      paymentKey: string | null
      amount: number
      approvedAt: string
      /** 카드 영수증 주소(1.10.0 · 단골-15 — receipt.url · 없으면 null) */
      receiptUrl: string | null
    }
  /** 승인된 결제가 없음 — pgStatus는 결제 대행사 상태 그대로(결제 기록이 없으면 null) */
  | { kind: "none"; pgStatus: string | null }
  /** 답하지 않음(닿지 못함 · 시간 초과 · 5xx · 「잠시 후 다시」) — 승인됐을 수 있다. 아무것도 바꾸지 않는다 */
  | { kind: "unavailable"; log: string }
  /** 우리 설정 · 요청 잘못(키 없음 · 틀린 키 · 그 밖 4xx) — 담당자가 고칠 수 없다(500 · 운영 로그 ERROR) */
  | { kind: "setup"; log: string }

/** 결제 조회의 답 가르기 — 시험이 쓰도록 따로 둔다 */
export function lookupOutcome(r: PgResult): PgLookup {
  const raw = r.ok ? "" : `${r.status} ${r.code} · ${r.message}`
  if (!r.ok) {
    if (r.code === "NOT_FOUND_PAYMENT") return { kind: "none", pgStatus: null }
    if (isSetupFault(r)) return { kind: "setup", log: raw }
    if (r.status === 0 || r.status >= 500 || RETRY.has(r.code))
      return { kind: "unavailable", log: raw }
    return { kind: "setup", log: raw }
  }
  const p = (r.data ?? {}) as {
    status?: unknown
    paymentKey?: unknown
    totalAmount?: unknown
    approvedAt?: unknown
  }
  const status = typeof p.status === "string" ? p.status : null
  if (status !== "DONE") return { kind: "none", pgStatus: status }
  if (
    typeof p.paymentKey !== "string" ||
    typeof p.totalAmount !== "number" ||
    typeof p.approvedAt !== "string" ||
    Number.isNaN(Date.parse(p.approvedAt))
  )
    // 승인됐다는데 칸이 없다 — 꼴을 모르면 아무것도 바꾸지 않는다(답하지 않음과 같게)
    return {
      kind: "unavailable",
      log: "DONE인데 paymentKey · totalAmount · approvedAt 꼴이 다름",
    }
  return {
    kind: "approved",
    paymentKey: p.paymentKey,
    amount: p.totalAmount,
    approvedAt: new Date(p.approvedAt).toISOString(),
    receiptUrl: receiptOf(r.data),
  }
}

/** 결제 객체의 영수증 주소(토스 Payment.receipt.url — receipt는 null일 수 있다 · https 주소만 받는다 · 1.10.0 단골-15) */
export function receiptOf(data: unknown): string | null {
  const url = (data as { receipt?: { url?: unknown } | null } | null)?.receipt
    ?.url
  return typeof url === "string" &&
    /^https:\/\/[^\s]+$/.test(url) &&
    url.length <= 500
    ? url
    : null
}

/** 주문 번호(orderId)로 결제 조회 */
export async function lookupByOrderId(orderNumber: string): Promise<PgLookup> {
  return lookupOutcome(
    await call(
      `/v1/payments/orders/${encodeURIComponent(orderNumber)}`,
      null,
      null
    )
  )
}

/** 결제 대행사 상태 → 담당자 말(어드민 목 lib/mock/trade.ts PG_STATUS_LABEL과 같은 표 · 그 밖은 값 그대로) */
const PG_STATUS_LABEL: Record<string, string> = {
  READY: "결제 시작 전",
  IN_PROGRESS: "카드 인증만 됨(승인 전)",
  ABORTED: "승인 실패",
  EXPIRED: "30분이 지나 만료",
  CANCELED: "결제 대행사에서 취소됨",
  PARTIAL_CANCELED: "일부 취소됨",
}
export const pgStatusName = (v: string | null) =>
  v === null ? "결제 기록 없음" : (PG_STATUS_LABEL[v] ?? v)
