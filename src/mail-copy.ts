// 메일 제목 · 본문 한 곳(6차 고침 24 — 전에는 staff · 주문 · 계정 · 어드민 거래 · 관리자 · 입금 기한 작업 여섯 파일에 흩어져 있었다)
// 글은 합니다체. 제목 꼴: 「[대런패키징] <일> — 주문 <번호>」 · 「… — 견적 <번호>」 — 번호 앞에 이름을 두고 번호 뒤에 조사를 붙이지 않는다
//   (6차 고침 4 — 숫자로 끝나는 번호는 조사를 틀리기 쉽다: es-hangul 2.4.0 josa가 「400가 · 401가」로 냄 · 실측)
// 보내는 곳(받는 주소 · 쌓기)은 src/shop/mail.ts sendMail — 여기는 글만 만든다

export type MailText = { subject: string; body: string }

/** 거래처에게 가는 메일의 머리 */
const SHOP = "[대런패키징]"
/** 관리자에게 가는 메일의 머리 */
const ADMIN = "[대런패키징 관리]"

/** 주문 메일 — 제목 끝에 주문 번호 */
const order = (number: string, subject: string, body: string): MailText => ({
  subject: `${SHOP} ${subject} — 주문 ${number}`,
  body,
})

// ── 가입 · 계정 ────────────────────────────────────────────

export const signupReceivedMail = (): MailText => ({
  subject: `${SHOP} 가입 신청을 받았습니다`,
  body: "담당자가 사업자 정보를 확인한 뒤 승인 결과를 메일로 알려 드립니다.",
})

export const signupApprovedMail = (): MailText => ({
  subject: `${SHOP} 거래처 가입이 승인되었습니다`,
  body: "이제 거래처 가격으로 주문 · 견적을 이용할 수 있습니다.",
})

export const signupRejectedMail = (reason: string): MailText => ({
  subject: `${SHOP} 거래처 가입이 반려되었습니다`,
  body: `사유: ${reason} — 수정해 재신청할 수 있습니다.`,
})

/** 비밀번호 재설정 — link는 토큰이 든 주소(보내거나 그만두면 본문의 토큰을 가린다 — mail.ts maskTokens) */
export const passwordResetMail = (link: string): MailText => ({
  subject: `${SHOP} 비밀번호 재설정`,
  body: `30분 안에 이 링크에서 새 비밀번호를 정해 주십시오: ${link}`,
})

// ── 견적 ───────────────────────────────────────────────────

/** until — 유효기한 ISO 시각 */
export const quoteOfferedMail = (number: string, until: string): MailText => ({
  subject: `${SHOP} 견적서가 도착했습니다 — 견적 ${number}`,
  body: `유효기한 ${until}까지 주문으로 전환할 수 있습니다.`,
})

/** 견적 거절(6차 고침 4 — 「견적이 거절되었습니다 — Q261115-399」 · 전에는 「견적 Q…을 드리지 못했습니다」) */
export const quoteRejectedMail = (
  number: string,
  reason: string
): MailText => ({
  subject: `${SHOP} 견적이 거절되었습니다 — ${number}`,
  body: `담당자가 견적 요청을 거절했습니다 — 사유: ${reason}`,
})

// ── 주문 ───────────────────────────────────────────────────

export const orderPlacedMail = (number: string, body: string): MailText =>
  order(number, "주문을 받았습니다", body)

/** 무통장 주문 안내 — deadline은 입금 기한 ISO 시각 */
export const transferGuide = (
  dep: { bank: string; number: string; holder: string },
  total: number,
  deadline: string
) =>
  `입금 계좌 ${dep.bank} ${dep.number}(${dep.holder}) · 금액 ${total}원 · 기한 ${deadline}`

export const cardGuide = (total: number) =>
  `카드 결제를 마치면 주문이 확정됩니다 · 금액 ${total}원`

export const transferConfirmedMail = (number: string, total: number) =>
  order(number, "입금을 확인했습니다", `${total}원 입금을 확인했습니다.`)

export const transferUndoneMail = (number: string) =>
  order(
    number,
    "입금 확인을 되돌렸습니다",
    "입금이 확인되지 않아 입금 대기로 되돌렸습니다."
  )

/** 카드 결제 — 거래처 결제 확인(approved) · 담당자 · 입금 기한 작업이 결제 대행사 승인대로 맞춤(confirmed) */
export const cardPaidMail = (
  number: string,
  total: number,
  how: "approved" | "confirmed"
) =>
  order(
    number,
    "결제가 끝났습니다",
    `카드 결제 ${total}원이 ${how === "approved" ? "승인" : "확인"}되었습니다.`
  )

export const shippedMail = (
  number: string,
  carrier: string,
  trackingNo: string
) =>
  order(
    number,
    "상품이 출고되었습니다",
    `${carrier} ${trackingNo} — 택배사 조회 페이지에서 배송을 확인하십시오.`
  )

export const refundedMail = (number: string, total: number) =>
  order(number, "환불이 끝났습니다", `${total}원을 환불했습니다.`)

/** 거래처가 입금 전에 취소 — cardCanceled면 승인된 카드 결제도 취소함 */
export const dealerCanceledMail = (number: string, cardCanceled: boolean) =>
  order(
    number,
    "주문이 취소되었습니다",
    cardCanceled
      ? "거래처가 입금 전에 취소했습니다. 승인된 카드 결제도 취소했습니다 — 카드사에 따라 며칠 걸릴 수 있습니다."
      : "거래처가 입금 전에 취소했습니다."
  )

/** 담당자 주문 취소(1.8.0 Q09) — refund: 무통장 결제 완료면 환불 안내 · 카드면 취소 안내 */
export const staffCanceledMail = (
  number: string,
  reason: string,
  refund: "transfer" | "card" | null
) =>
  order(
    number,
    "주문이 취소되었습니다",
    `담당자가 주문을 취소했습니다 — 사유: ${reason}.${
      refund === "transfer"
        ? " 알려 주신 계좌로 환불해 드립니다."
        : refund === "card"
          ? " 카드 결제를 취소했습니다. 카드사에 따라 며칠 걸릴 수 있습니다."
          : ""
    }`
  )

export const cancelRequestDoneMail = (number: string) =>
  order(number, "주문이 취소되었습니다", "취소 요청을 처리했습니다.")

/** 취소 · 반품 요청 거절(1.10.0) — kind 「취소」 · 「반품」 */
export const claimRejectedMail = (
  number: string,
  kind: string,
  reason: string
) =>
  order(
    number,
    `${kind} 요청을 받지 못했습니다`,
    `담당자가 ${kind} 요청을 거절했습니다 — 사유: ${reason}`
  )

/** 입금 기한 작업의 자동 취소 — deadline은 입금 기한 ISO 시각 */
export const autoCanceledMail = (number: string, deadline: string) =>
  order(
    number,
    "입금 기한이 지나 주문이 취소되었습니다",
    `결제 기한 ${deadline}까지 결제가 확인되지 않았습니다.`
  )

// ── 관리자 ─────────────────────────────────────────────────

/** 관리자 초대 — again이면 다시 보낸 초대 · link는 토큰이 든 주소 */
export const adminInviteMail = (p: {
  by: string
  name: string
  role: string
  hours: number
  link: string
  again: boolean
}): MailText => ({
  subject: `${ADMIN} 관리자로 초대되었습니다`,
  body:
    (p.again
      ? "다시 보낸 초대 메일입니다 — 앞서 받은 링크는 쓸 수 없습니다.\n"
      : "") +
    `${p.by}님이 ${p.name}님을 「${p.role}」(으)로 초대했습니다. ${p.hours}시간 안에 이 링크에서 먼저 비밀번호를 정해 주십시오 — 비밀번호를 정하기 전에는 로그인할 수 없습니다: ${p.link}`,
})
