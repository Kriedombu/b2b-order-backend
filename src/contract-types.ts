// 계약(contract/openapi.yaml)의 값 목록 — 거절 코드 · 상태 · 정렬. 순서까지 계약 enum과 같다(거절 enum은 「순서가 우선순위」)
// 시험 test/contract-types.test.ts가 계약 원본의 enum과 하나씩 맞춘다 — 계약을 바꾸면 여기서 빨간불
// src/messages.ts(사용자 웹 lib/api/messages.ts의 사본)가 이 파일에서 타입을 가져온다 — 이름은 사용자 웹 lib/api/types.ts와 같다

export const AUTH_REJECTION_CODES = [
  "INVALID_CREDENTIALS",
  "TOO_MANY_ATTEMPTS",
  "WRONG_PASSWORD",
  "TOKEN_EXPIRED",
  "TOKEN_USED",
  "REAUTH_REQUIRED",
  "ACCOUNT_SUSPENDED",
  "ACCOUNT_WITHDRAWN",
] as const
export const SIGNUP_REJECTION_CODES = [
  "AGREEMENT_REQUIRED",
  "BIZNO_INVALID",
  "EMAIL_TAKEN",
  "BIZNO_TAKEN",
  "FILE_INVALID",
  "NOT_REJECTED",
  "NOT_PENDING",
] as const
export const WITHDRAW_REJECTION_CODES = [
  "WRONG_PASSWORD",
  "HAS_ACTIVE_ORDERS",
  "HAS_PENDING_REFUND",
] as const
export const PRODUCT_REJECTION_CODES = [
  "PRODUCT_NOT_FOUND",
  "PRODUCT_NOT_OFFERED",
] as const
export const CART_REJECTION_CODES = [
  "PRODUCT_NOT_OFFERED",
  "DISCONTINUED",
  "QTY_BELOW_MOQ",
  "QTY_NOT_MULTIPLE",
  "OUT_OF_STOCK",
] as const
export const ORDER_REJECTION_CODES = [
  "AGREEMENT_REQUIRED",
  "PAY_METHOD_NOT_ALLOWED",
  "CART_EMPTY",
  "QUOTE_NOT_OFFERED",
  "QUOTE_EXPIRED",
  "QUOTE_ALREADY_CONVERTED",
  "LINES_CHANGED",
  "LINE_UNAVAILABLE",
  "QTY_RULE",
  "OUT_OF_STOCK",
  "PRICE_CHANGED",
  "PAYMENT_NOT_ALLOWED",
  "PAYMENT_MISMATCH",
] as const
export const ORDER_ACTION_REJECTION_CODES = [
  "NOT_CANCELABLE",
  "NOT_REQUESTABLE",
  "ALREADY_REQUESTED",
  "RETURN_PERIOD_OVER",
  "NON_RETURNABLE",
  "REFUND_ACCOUNT_REQUIRED",
  "PG_UNAVAILABLE",
  "CLAIM_CLOSED",
  "REFUND_ACCOUNT_LOCKED",
] as const
export const QUOTE_REJECTION_CODES = [
  "QUOTE_NOT_ALLOWED",
  "BASKET_EMPTY",
  "LINE_UNAVAILABLE",
  "QTY_RULE",
  "QUOTE_CLOSED",
  "NOT_REQUOTABLE",
] as const
export const ORDER_STATUSES = [
  "awaiting_payment",
  "paid",
  "preparing",
  "shipped",
  "canceled",
  "auto_canceled",
  "cancel_requested",
  "return_requested",
  "returned",
] as const
export const PRODUCT_SORTS = [
  "recommended",
  "new",
  "price_asc",
  "price_desc",
  "sku",
] as const

/** 계약 enum 이름 → 위 목록(시험이 계약과 맞춘다) */
/** 감사 기록 행동(어드민 AuditAction — 계약 순서 · 1.3.0에 admin.accept · 1.10.0에 정지 · 거절 · 일괄 등록 · 내려받기) */
export const AUDIT_ACTIONS = [
  "session.login",
  "session.login_failed",
  "session.logout",
  "me.update",
  "me.password",
  "admin.invite",
  "admin.accept",
  "admin.role",
  "admin.disable",
  "admin.enable",
  "signup.view",
  "signup.file",
  "signup.approve",
  "signup.reject",
  "account.view",
  "account.update",
  "account.pricing",
  "account.suspend",
  "account.resume",
  "account.biz_cert",
  "account.biz_cert_replace",
  "grade.create",
  "grade.update",
  "grade.delete",
  "product.create",
  "product.update",
  "product.price",
  "category.create",
  "category.update",
  "category.delete",
  "quote.offer",
  "quote.reject",
  "order.view",
  "order.status",
  "order.claim_reject",
  "order.shipment",
  "order.memo",
  "order.import",
  "payment.confirm",
  "inquiry.answer",
  "notice.create",
  "notice.update",
  "notice.delete",
  "faq.create",
  "faq.update",
  "faq.delete",
  "banner.create",
  "banner.update",
  "banner.delete",
  "settings.update",
  "excel.upload",
  "excel.products",
  "excel.orders",
  "excel.prices",
  "excel.stats",
  "excel.audit",
] as const

/** 검색 칸 고르기(1.11.0 — 라) */
export const PRODUCT_SEARCH_FIELDS = ["all", "name", "sku", "spec"] as const
export const DEALER_SEARCH_FIELDS = [
  "all",
  "company",
  "bizNo",
  "manager",
  "email",
] as const

/** 견적함 줄 알림(1.12.0 · 나 — 장바구니 판정 · price_changed 없음) */
export const QUOTE_BASKET_LINE_NOTICES = [
  "none",
  "unavailable",
  "qty_rule",
  "stock_short",
] as const

export const CONTRACT_ENUMS = {
  AuthRejectionCode: AUTH_REJECTION_CODES,
  SignupRejectionCode: SIGNUP_REJECTION_CODES,
  WithdrawRejectionCode: WITHDRAW_REJECTION_CODES,
  ProductRejectionCode: PRODUCT_REJECTION_CODES,
  CartRejectionCode: CART_REJECTION_CODES,
  OrderRejectionCode: ORDER_REJECTION_CODES,
  OrderActionRejectionCode: ORDER_ACTION_REJECTION_CODES,
  QuoteRejectionCode: QUOTE_REJECTION_CODES,
  OrderStatus: ORDER_STATUSES,
  ProductSort: PRODUCT_SORTS,
  AuditAction: AUDIT_ACTIONS,
  ProductSearchField: PRODUCT_SEARCH_FIELDS,
  DealerSearchField: DEALER_SEARCH_FIELDS,
  QuoteBasketLineNotice: QUOTE_BASKET_LINE_NOTICES,
} as const
export type QuoteBasketLineNotice = (typeof QUOTE_BASKET_LINE_NOTICES)[number]

export type AuthRejectionCode = (typeof AUTH_REJECTION_CODES)[number]
export type SignupRejectionCode = (typeof SIGNUP_REJECTION_CODES)[number]
export type WithdrawRejectionCode = (typeof WITHDRAW_REJECTION_CODES)[number]
export type ProductRejectionCode = (typeof PRODUCT_REJECTION_CODES)[number]
export type CartRejectionCode = (typeof CART_REJECTION_CODES)[number]
export type OrderRejectionCode = (typeof ORDER_REJECTION_CODES)[number]
export type OrderActionRejectionCode =
  (typeof ORDER_ACTION_REJECTION_CODES)[number]
export type QuoteRejectionCode = (typeof QUOTE_REJECTION_CODES)[number]
export type OrderStatus = (typeof ORDER_STATUSES)[number]
export type ProductSort = (typeof PRODUCT_SORTS)[number]
export type ProductSearchField = (typeof PRODUCT_SEARCH_FIELDS)[number]
export type DealerSearchField = (typeof DEALER_SEARCH_FIELDS)[number]
export type PaymentMethod = "transfer" | "card"
export type PaymentStatus =
  "pending" | "paid" | "failed" | "canceled" | "refund_pending" | "refunded"
export type AccountStatus =
  "pending" | "rejected" | "approved" | "withdrawn" | "suspended"
export type StockLevel = "in" | "low" | "out"
export type CartLineNotice =
  "none" | "price_changed" | "stock_short" | "unavailable" | "qty_rule"
export type OrderAction =
  | "pay_card"
  | "cancel"
  | "request_cancel"
  | "request_return"
  | "reorder"
  | "withdraw_claim"
  | "refund_account"

export type BankAccount = { bank: string; number: string; holder: string }

/** 계약 Settings */
export type Settings = {
  transferDeadlineDays: number
  depositAccount: BankAccount
  returnPeriodDays: number
  quoteValidDays?: number
  vatRate: number
  documents: { doc: "terms" | "privacy"; version: string; title: string }[]
  /** 은행 고르기 목록(1.10.0 · 결정 ⑭) */
  banks: string[]
}

export type Problem = {
  type: string
  title: string
  status: number
  code: string
  detail?: string
  [extra: string]: unknown
}
