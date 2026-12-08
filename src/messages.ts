// 사본 — 사용자 웹 lib/api/messages.ts(문구 원본)를 import 경로만 바꿔 그대로(pnpm check:messages). 고치려면 원본을 고치고 다시 복사한다
// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- 원본은 사용자 웹 tsconfig(noUncheckedIndexedAccess 없음)로 검사된다. 이 레포의 더 엄한 설정으로 다시 검사하지 않는다
// @ts-nocheck
// 계약 거절 문구 — 「이유 + 다음에 할 일」. 숫자는 운영 설정값(Settings)에서 받는다(화면에 박지 않는다)
// 목(lib/mock/service.ts)이 problem에 이 문구를 담고, 검토 상태(?state=reject-…)도 그대로 보인다 — 브라우저에서도 불러 쓰므로 서버 전용 코드를 두지 않는다
// 화면 쪽 모듈이다(lib/api) — 화면은 목을 부르지 않는다(lint)
// 코드 묶음마다 Record<코드, …> — 계약에 코드를 더하거나 빼면 여기서 타입 오류가 난다
import type {
  AuthRejectionCode,
  CartRejectionCode,
  OrderActionRejectionCode,
  OrderRejectionCode,
  ProductRejectionCode,
  QuoteRejectionCode,
  Settings,
  SignupRejectionCode,
  WithdrawRejectionCode,
} from "./contract-types.ts"

type Rules = Pick<Settings, "transferDeadlineDays" | "returnPeriodDays">
type Text = string | ((s: Rules) => string)
type Rejection = { title: string; detail: Text }

/** 계약 밖이지만 모든 연산이 같이 쓰는 코드(responses의 공용 응답) */
export type CommonCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "ACCOUNT_NOT_APPROVED"
  | "NOT_FOUND"
  | "IDEMPOTENCY_KEY_REUSED"
  | "INTERNAL"
  | "ACCOUNT_SUSPENDED"
  | "DEMO_LOCKED"

const COMMON: Record<CommonCode, Rejection> = {
  BAD_REQUEST: {
    title: "요청이 올바르지 않습니다",
    detail: "입력한 값을 확인한 뒤 다시 보내 주십시오.",
  },
  UNAUTHORIZED: {
    title: "로그인이 필요합니다",
    detail: "로그인한 뒤 다시 시도해 주십시오.",
  },
  ACCOUNT_NOT_APPROVED: {
    title: "가입 승인 뒤에 이용할 수 있습니다",
    detail:
      "거래처 승인이 끝나면 가격 보기 · 주문 · 견적을 이용할 수 있습니다. 가입 상태는 마이페이지에서 확인해 주십시오.",
  },
  NOT_FOUND: {
    title: "찾을 수 없습니다",
    detail: "주소를 확인하거나 목록에서 다시 찾아 주십시오.",
  },
  IDEMPOTENCY_KEY_REUSED: {
    title: "이미 처리된 요청과 내용이 다릅니다",
    detail: "화면을 새로고침한 후 다시 시도해 주십시오.",
  },
  // 처리하지 못한 서버 오류(계약 1.7.0 ServerError — D13). 클라이언트의 SERVER_ERROR(problem+json이 아닌 5xx)도 이 글을 쓴다(lib/api/client.ts)
  INTERNAL: {
    title: "일시적인 오류가 생겼습니다",
    detail:
      "서버에서 요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주십시오. 계속 안 되면 고객센터에 알려 주십시오.",
  },
  // 정지된 거래처(계약 1.10.0 · 8-① — components/responses/Suspended · 403 · 모든 거래처 연산)
  ACCOUNT_SUSPENDED: {
    title: "거래가 정지된 계정입니다",
    detail:
      "지금은 주문 · 견적을 이용할 수 없습니다. 정지 사유와 해제는 담당자에게 문의해 주십시오.",
  },
  // 데모 배포의 체험 계정에서 막힌 동작(계약 1.14.0 — components/responses/DemoLocked · 403 · 공통 코드). 거래처는 비밀번호 변경 · 탈퇴
  DEMO_LOCKED: {
    title: "데모에서는 이 기능을 이용할 수 없습니다",
    detail:
      "체험 계정은 여러 방문자가 함께 씁니다. 비밀번호 변경 · 탈퇴처럼 다음 방문자를 막을 수 있는 기능은 데모에서 막혀 있습니다.",
  },
}

const AUTH: Record<AuthRejectionCode, Rejection> = {
  INVALID_CREDENTIALS: {
    title: "로그인하지 못했습니다",
    detail:
      "이메일이나 비밀번호가 맞지 않습니다. 다시 입력하거나 비밀번호를 재설정해 주십시오.",
  },
  TOO_MANY_ATTEMPTS: {
    title: "잠시 뒤 다시 시도해 주십시오",
    // 로그인 · 비밀번호 다시 확인이 같은 셈(계약 1.9.0) — 「로그인 시도」라고 하지 않는다
    detail:
      "비밀번호를 여러 번 틀려 잠시 막았습니다. 안내한 시간이 지난 뒤 다시 시도하거나 비밀번호를 재설정해 주십시오.",
  },
  WRONG_PASSWORD: {
    title: "현재 비밀번호가 맞지 않습니다",
    detail: "현재 비밀번호를 다시 입력해 주십시오.",
  },
  TOKEN_EXPIRED: {
    title: "링크가 만료되었습니다",
    detail:
      "재설정 링크는 30분 동안만 사용할 수 있습니다. 비밀번호 재설정을 다시 요청해 주십시오.",
  },
  TOKEN_USED: {
    title: "이미 쓴 링크입니다",
    detail:
      "재설정 링크는 한 번만 사용할 수 있습니다. 새 비밀번호로 로그인하거나 재설정을 다시 요청해 주십시오.",
  },
  // 계정 정보 비밀번호 다시 확인(계약 1.9.0 · 손 시험 ⑤) — 비밀번호 변경 · 담당자 정보 변경 403
  REAUTH_REQUIRED: {
    title: "비밀번호를 다시 확인해 주십시오",
    detail:
      "비밀번호를 확인한 지 10분이 지났거나 아직 확인하지 않아 변경하지 않았습니다. 현재 비밀번호를 입력해 확인한 뒤 다시 저장해 주십시오.",
  },
  // 로그인 — 비밀번호가 맞을 때만 알린다(계약 1.10.0 · 8-① · 정책 ⑫ — 계정이 있는지 드러내지 않게)
  ACCOUNT_SUSPENDED: {
    title: "거래가 정지된 계정입니다",
    detail:
      "지금은 로그인할 수 없습니다. 정지 사유와 해제는 담당자에게 문의해 주십시오.",
  },
  ACCOUNT_WITHDRAWN: {
    title: "탈퇴한 계정입니다",
    detail:
      "같은 사업자로 다시 가입할 수 있습니다. 지난 주문 기록은 그대로 남아 있습니다.",
  },
}

const SIGNUP: Record<SignupRejectionCode, Rejection> = {
  AGREEMENT_REQUIRED: {
    title: "필수 약관에 동의해 주십시오",
    detail: "이용약관과 개인정보 처리방침에 모두 동의해야 가입할 수 있습니다.",
  },
  BIZNO_INVALID: {
    title: "사업자등록번호를 확인해 주십시오",
    detail:
      "사업자등록번호 10자리가 형식에 맞지 않습니다. 사업자등록증의 번호를 다시 입력해 주십시오.",
  },
  EMAIL_TAKEN: {
    title: "이미 가입된 이메일입니다",
    detail:
      "로그인하거나 다른 이메일로 가입해 주십시오. 비밀번호가 기억나지 않으면 재설정해 주십시오.",
  },
  BIZNO_TAKEN: {
    title: "이미 가입된 사업자등록번호입니다",
    detail:
      "한 사업자는 계정 하나로 이용할 수 있습니다. 이미 가입했거나 반려됐다면 로그인해 다시 신청해 주십시오. 담당자가 바뀌었으면 고객센터에 문의해 주십시오.",
  },
  FILE_INVALID: {
    title: "파일을 첨부하지 못했습니다",
    detail:
      "사업자등록증은 JPG · PNG 파일로 4MB까지 첨부할 수 있습니다. 파일을 확인한 뒤 다시 첨부해 주십시오.",
  },
  NOT_REJECTED: {
    title: "재신청할 수 없는 상태입니다",
    detail:
      "반려된 가입만 수정해 재신청할 수 있습니다. 가입 상태를 새로고침해 확인해 주십시오.",
  },
  // 가입 신청 취소(계약 1.10.0 · 정책 ⑬ — cancelSignup) — 승인 대기 · 반려만
  NOT_PENDING: {
    title: "신청을 취소할 수 없습니다",
    detail:
      "가입 신청을 취소할 수 있는 건 승인 대기 · 반려 상태일 때뿐입니다. 화면을 새로고침해 지금 상태를 확인해 주십시오.",
  },
}

const WITHDRAW: Record<WithdrawRejectionCode, Rejection> = {
  WRONG_PASSWORD: AUTH.WRONG_PASSWORD,
  HAS_ACTIVE_ORDERS: {
    title: "진행 중인 주문이 있습니다",
    detail:
      "입금 · 결제 대기 · 결제 완료 · 출고 준비 · 취소나 반품 요청 중인 주문이 끝나면 탈퇴할 수 있습니다. 주문 내역에서 확인해 주십시오.",
  },
  HAS_PENDING_REFUND: {
    title: "처리 중인 환불이 있습니다",
    detail:
      "환불이 끝나면 탈퇴할 수 있습니다. 결제 내역에서 환불 상태를 확인해 주십시오.",
  },
}

const PRODUCT: Record<ProductRejectionCode, Rejection> = {
  PRODUCT_NOT_FOUND: {
    title: "상품을 찾을 수 없습니다",
    detail: "주소를 확인하거나 상품 목록에서 다시 찾아 주십시오.",
  },
  PRODUCT_NOT_OFFERED: {
    title: "이 거래처에 공개되지 않은 상품입니다",
    detail:
      "이 상품은 지금 거래처 계약에 들어 있지 않습니다. 필요하면 상품 문의로 알려 주십시오.",
  },
}

const CART: Record<CartRejectionCode, Rejection> = {
  PRODUCT_NOT_OFFERED: PRODUCT.PRODUCT_NOT_OFFERED,
  DISCONTINUED: {
    title: "판매 중지된 상품입니다",
    detail:
      "이 상품은 판매가 중지되었습니다. 같은 카테고리의 다른 상품을 찾아 주십시오.",
  },
  QTY_BELOW_MOQ: {
    title: "최소 주문 수량보다 적습니다",
    detail: "상품마다 정한 최소 주문 수량 이상으로 담아 주십시오.",
  },
  QTY_NOT_MULTIPLE: {
    title: "주문 단위에 맞지 않습니다",
    detail:
      "수량을 상품의 주문 단위 배수로 맞춰 주십시오. 수량 칸의 +/− 버튼이 단위만큼 오르내립니다.",
  },
  OUT_OF_STOCK: {
    title: "재고가 모자랍니다",
    detail:
      "현재 재고보다 많습니다. 수량을 줄이거나 견적 요청으로 납기를 문의해 주십시오.",
  },
}

const ORDER: Record<OrderRejectionCode, Rejection> = {
  // 주문 약관 동의(계약 1.10.0 R07 — 가입과 같은 규칙 · 견적 주문도 같은 글)
  AGREEMENT_REQUIRED: {
    title: "필수 약관에 동의해 주십시오",
    detail:
      "이용약관과 개인정보 처리방침에 모두 동의해야 주문할 수 있습니다. 약관이 바뀌었으면 새 판을 확인한 뒤 다시 동의해 주십시오.",
  },
  PAY_METHOD_NOT_ALLOWED: {
    title: "이용할 수 없는 결제 수단입니다",
    detail: "거래처 등급에서 이용할 수 있는 결제 수단을 선택해 주십시오.",
  },
  CART_EMPTY: {
    title: "장바구니가 비었습니다",
    detail: "상품을 담은 뒤 주문해 주십시오.",
  },
  QUOTE_NOT_OFFERED: {
    title: "아직 견적서가 오지 않았습니다",
    detail:
      "담당자가 견적서를 보내면 주문으로 전환할 수 있습니다. 견적 내역에서 상태를 확인해 주십시오.",
  },
  QUOTE_EXPIRED: {
    title: "견적서 유효기한이 지났습니다",
    detail:
      "기한이 지난 견적서는 주문으로 전환할 수 없습니다. 같은 품목으로 견적을 다시 요청해 주십시오.",
  },
  QUOTE_ALREADY_CONVERTED: {
    title: "이미 주문으로 전환된 견적입니다",
    detail:
      "견적서 하나는 한 번만 주문으로 전환할 수 있습니다. 주문 내역에서 확인해 주십시오.",
  },
  LINES_CHANGED: {
    title: "주문 내용이 바뀌었습니다",
    detail:
      "주문서를 연 뒤 장바구니의 품목이나 수량이 바뀌었습니다(다른 창에서 수정했을 수 있습니다). 바뀐 내용을 확인하고 다시 주문해 주십시오.",
  },
  LINE_UNAVAILABLE: {
    title: "주문할 수 없는 품목이 있습니다",
    detail:
      "판매 중지되었거나 거래처에 공개되지 않은 품목이 있습니다. 표시된 품목을 삭제하고 다시 주문해 주십시오.",
  },
  QTY_RULE: {
    title: "수량을 확인해 주십시오",
    detail:
      "최소 주문 수량 이상, 주문 단위의 배수로 맞춰 주십시오. 표시된 품목의 수량을 수정한 후 다시 주문해 주십시오.",
  },
  OUT_OF_STOCK: {
    title: "재고가 모자랍니다",
    detail:
      "그사이 재고가 줄었습니다. 표시된 품목의 수량을 줄이거나 삭제하고 다시 주문해 주십시오.",
  },
  PRICE_CHANGED: {
    title: "가격이 바뀌었습니다",
    detail:
      "주문서를 연 뒤 공급가가 바뀌었습니다. 표시된 품목의 새 단가와 합계를 확인하고 다시 주문해 주십시오.",
  },
  PAYMENT_NOT_ALLOWED: {
    title: "지금은 결제할 수 없습니다",
    detail:
      "이미 결제했거나, 취소됐거나, 결제 기한이 지난 주문입니다. 주문 상세를 새로고침해 확인해 주십시오.",
  },
  PAYMENT_MISMATCH: {
    title: "결제 금액이 주문과 다릅니다",
    detail:
      "결제를 승인하지 않았습니다. 주문 상세에서 금액을 확인한 뒤 다시 결제해 주십시오.",
  },
}

/** 견적에서 온 주문서의 거절(계약 1.7.0 placeOrder 설명 — B15). 견적서 줄은 주문서에서 수정 · 삭제할 수 없다 — 코드는 ORDER와 같고 글만 견적 기준 */
const QUOTE_ORDER: Record<OrderRejectionCode, Rejection> = {
  ...ORDER,
  LINE_UNAVAILABLE: {
    title: "주문할 수 없는 품목이 있습니다",
    detail:
      "견적서 품목 가운데 판매가 중지되었거나 거래처에 공개되지 않은 품목이 있습니다. 견적서에서는 품목을 삭제할 수 없으니, 장바구니에 담아 주문하거나 견적을 다시 요청해 주십시오.",
  },
  QTY_RULE: {
    title: "견적 수량이 주문 기준과 맞지 않습니다",
    detail:
      "견적을 받은 뒤 최소 주문 수량이나 주문 단위가 바뀌었습니다. 견적서 수량은 여기서 수정할 수 없으니 문의하기로 담당자에게 알려 주십시오.",
  },
  OUT_OF_STOCK: {
    title: "재고가 모자랍니다",
    detail:
      "견적서 수량보다 지금 재고가 적습니다. 견적서 수량은 여기서 수정할 수 없으니 문의하기로 납기를 담당자에게 물어봐 주십시오.",
  },
  PRICE_CHANGED: {
    title: "견적 단가가 바뀌었습니다",
    detail:
      "담당자가 견적서를 다시 보냈습니다. 표시된 품목의 새 단가와 합계를 확인하고 다시 주문해 주십시오.",
  },
}

const ORDER_ACTION: Record<OrderActionRejectionCode, Rejection> = {
  NOT_CANCELABLE: {
    title: "바로 취소할 수 없는 주문입니다",
    detail:
      "입금 대기 중인 주문만 바로 취소할 수 있습니다. 주문 상세를 새로고침해 지금 상태와 할 수 있는 일을 확인해 주십시오.",
  },
  NOT_REQUESTABLE: {
    title: "지금 상태에서는 요청할 수 없습니다",
    detail:
      "주문 상태가 바뀌었습니다. 출고된 주문은 취소 대신 반품 요청으로 신청해 주십시오. 주문 상세를 새로고침해 확인해 주십시오.",
  },
  ALREADY_REQUESTED: {
    title: "이미 요청한 주문입니다",
    detail:
      "담당자가 요청을 처리하고 있습니다. 주문 상세에서 진행 상태를 확인해 주십시오.",
  },
  RETURN_PERIOD_OVER: {
    title: "반품 신청 기한이 지났습니다",
    detail: (s) =>
      `반품은 출고일로부터 ${s.returnPeriodDays}일 이내에 신청할 수 있습니다. 문의하기로 사정을 알려 주십시오.`,
  },
  NON_RETURNABLE: {
    title: "반품할 수 없는 품목이 있습니다",
    detail:
      "반품 불가로 표시된 품목이 든 주문입니다. 문의하기로 사정을 알려 주십시오.",
  },
  REFUND_ACCOUNT_REQUIRED: {
    title: "환불 계좌를 입력해 주십시오",
    detail: "무통장 입금 주문은 환불받을 계좌가 있어야 요청할 수 있습니다.",
  },
  // 바로 취소(카드 입금 대기)에서 결제 대행사가 답하지 않음(계약 1.9.0 · 502 — 바뀌지 않음 · 다시 시도)
  PG_UNAVAILABLE: {
    title: "결제 상태를 확인하지 못했습니다",
    detail:
      "카드 결제사의 응답이 없어 주문을 취소하지 않았습니다. 주문과 결제는 그대로입니다. 잠시 뒤 다시 시도해 주십시오. 계속 안 되면 고객센터에 알려 주십시오.",
  },
  // 요청 거두기(계약 1.10.0 — withdrawClaim) — 담당자가 이미 처리했거나 열린 요청이 없음
  CLAIM_CLOSED: {
    title: "이미 처리된 요청입니다",
    detail: "주문 상세를 새로고침해 처리 결과를 확인해 주십시오.",
  },
  // 환불 계좌 고치기(계약 1.10.0 R16 — updateRefundAccount) — 환불 대기일 때만
  REFUND_ACCOUNT_LOCKED: {
    title: "환불 계좌를 바꿀 수 없습니다",
    detail:
      "환불 대기일 때만 계좌를 바꿀 수 있습니다. 환불이 끝났거나 요청이 처리되었으면 주문 상세를 새로고침해 확인해 주십시오.",
  },
}

const QUOTE: Record<QuoteRejectionCode, Rejection> = {
  QUOTE_NOT_ALLOWED: {
    title: "견적 요청을 이용할 수 없는 등급입니다",
    detail:
      "거래처 등급에 견적 요청 권한이 없습니다. 필요하면 고객센터에 문의해 주십시오.",
  },
  BASKET_EMPTY: {
    title: "견적함이 비었습니다",
    detail: "견적받을 상품을 견적함에 담은 뒤 요청해 주십시오.",
  },
  LINE_UNAVAILABLE: ORDER.LINE_UNAVAILABLE,
  QTY_RULE: ORDER.QTY_RULE,
  // 견적 요청 거두기(계약 1.10.0 — withdrawQuote) — 요청됨이 아님
  QUOTE_CLOSED: {
    title: "이미 처리된 견적입니다",
    detail: "새로고침해 지금 견적 상태를 확인해 주십시오.",
  },
  // 같은 품목으로 다시 요청(계약 1.11.0 — requoteQuote) — 요청됨 · 견적서 유효 · 전환됨 · 이미 다시 요청함
  NOT_REQUOTABLE: {
    title: "다시 요청할 수 없는 견적입니다",
    detail:
      "진행 중이거나 이미 다시 요청한 견적입니다. 새로고침해 지금 상태를 확인해 주십시오.",
  },
}

/** 같은 품목으로 다시 요청(계약 1.11.0 requoteQuote)의 거절 — 한 줄이라도 걸리면 통째로 거절(변경안 1절 · 3절 ③). 코드는 QUOTE와 같고 글만 다시 요청 기준 */
const REQUOTE: Record<QuoteRejectionCode, Rejection> = {
  ...QUOTE,
  LINE_UNAVAILABLE: {
    title: "같은 품목으로 요청할 수 없습니다",
    detail:
      "판매하지 않거나 공개되지 않은 품목이 있습니다. 견적함에 다시 담아 요청해 주십시오.",
  },
  QTY_RULE: {
    title: "주문 수량 기준이 바뀐 품목이 있습니다",
    detail:
      "최소 주문 수량이나 주문 단위가 바뀌어 같은 수량으로 요청할 수 없습니다. 견적함에 다시 담아 요청해 주십시오.",
  },
}

/** 코드 묶음 — 목이 거절을 만들 때 고르는 이름 */
export const REJECTIONS = {
  common: COMMON,
  auth: AUTH,
  signup: SIGNUP,
  withdraw: WITHDRAW,
  product: PRODUCT,
  cart: CART,
  order: ORDER,
  quoteOrder: QUOTE_ORDER,
  orderAction: ORDER_ACTION,
  quote: QUOTE,
  requote: REQUOTE,
} as const

export type RejectionGroup = keyof typeof REJECTIONS
export type CodeOf<G extends RejectionGroup> = keyof (typeof REJECTIONS)[G] &
  string

/** 거절 제목 · 문구 — 문구의 숫자는 운영 설정값에서 */
export function rejection<G extends RejectionGroup>(
  group: G,
  code: CodeOf<G>,
  rules: Rules
): { title: string; detail: string } {
  const r = (REJECTIONS[group] as Record<string, Rejection>)[code]
  return {
    title: r.title,
    detail: typeof r.detail === "function" ? r.detail(rules) : r.detail,
  }
}

/** 받은 problem의 code가 계약(또는 공용) 안인가 — detail이 비었을 때 이 문구로 채운다 */
export function isKnownCode(code: string): boolean {
  return Object.values(REJECTIONS).some((g) => Object.hasOwn(g, code))
}
