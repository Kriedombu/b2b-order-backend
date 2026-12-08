// 메일 글 한 곳(6차 고침 24 — src/mail-copy.ts) · 견적 거절 제목(6차 고침 4 — 번호 뒤에 조사 없이)
// 옮기기 전 여섯 파일의 글을 그대로 옮겼는지(거절 제목만 바뀜) · 메일 글이 다시 흩어지지 않는지
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"

import * as copy from "../src/mail-copy.ts"
import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

test("글 — 옮기기 전과 같다(견적 거절 제목만 6차 고침 4대로)", () => {
  const N = "261115-0001"
  const cases: [copy.MailText, string, string][] = [
    [
      copy.signupReceivedMail(),
      "[대런패키징] 가입 신청을 받았습니다",
      "담당자가 사업자 정보를 확인한 뒤 승인 결과를 메일로 알려 드립니다.",
    ],
    [
      copy.signupApprovedMail(),
      "[대런패키징] 거래처 가입이 승인되었습니다",
      "이제 거래처 가격으로 주문 · 견적을 이용할 수 있습니다.",
    ],
    [
      copy.signupRejectedMail("서류 흐림"),
      "[대런패키징] 거래처 가입이 반려되었습니다",
      "사유: 서류 흐림 — 수정해 재신청할 수 있습니다.",
    ],
    [
      copy.passwordResetMail("/r?token=x"),
      "[대런패키징] 비밀번호 재설정",
      "30분 안에 이 링크에서 새 비밀번호를 정해 주십시오: /r?token=x",
    ],
    [
      copy.quoteOfferedMail("Q261115-399", "2026-11-20T14:59:59.999Z"),
      "[대런패키징] 견적서가 도착했습니다 — 견적 Q261115-399",
      "유효기한 2026-11-20T14:59:59.999Z까지 주문으로 전환할 수 있습니다.",
    ],
    [
      copy.quoteRejectedMail("Q261115-399", "단종"),
      "[대런패키징] 견적이 거절되었습니다 — Q261115-399",
      "담당자가 견적 요청을 거절했습니다 — 사유: 단종",
    ],
    [
      copy.orderPlacedMail(N, copy.cardGuide(1100)),
      `[대런패키징] 주문을 받았습니다 — 주문 ${N}`,
      "카드 결제를 마치면 주문이 확정됩니다 · 금액 1100원",
    ],
    [
      copy.orderPlacedMail(
        N,
        copy.transferGuide(
          { bank: "국민은행", number: "1-2", holder: "대런" },
          1100,
          "D"
        )
      ),
      `[대런패키징] 주문을 받았습니다 — 주문 ${N}`,
      "입금 계좌 국민은행 1-2(대런) · 금액 1100원 · 기한 D",
    ],
    [
      copy.transferConfirmedMail(N, 1100),
      `[대런패키징] 입금을 확인했습니다 — 주문 ${N}`,
      "1100원 입금을 확인했습니다.",
    ],
    [
      copy.transferUndoneMail(N),
      `[대런패키징] 입금 확인을 되돌렸습니다 — 주문 ${N}`,
      "입금이 확인되지 않아 입금 대기로 되돌렸습니다.",
    ],
    [
      copy.cardPaidMail(N, 1100, "approved"),
      `[대런패키징] 결제가 끝났습니다 — 주문 ${N}`,
      "카드 결제 1100원이 승인되었습니다.",
    ],
    [
      copy.cardPaidMail(N, 1100, "confirmed"),
      `[대런패키징] 결제가 끝났습니다 — 주문 ${N}`,
      "카드 결제 1100원이 확인되었습니다.",
    ],
    [
      copy.shippedMail(N, "CJ대한통운", "123"),
      `[대런패키징] 상품이 출고되었습니다 — 주문 ${N}`,
      "CJ대한통운 123 — 택배사 조회 페이지에서 배송을 확인하십시오.",
    ],
    [
      copy.refundedMail(N, 1100),
      `[대런패키징] 환불이 끝났습니다 — 주문 ${N}`,
      "1100원을 환불했습니다.",
    ],
    [
      copy.dealerCanceledMail(N, false),
      `[대런패키징] 주문이 취소되었습니다 — 주문 ${N}`,
      "거래처가 입금 전에 취소했습니다.",
    ],
    [
      copy.dealerCanceledMail(N, true),
      `[대런패키징] 주문이 취소되었습니다 — 주문 ${N}`,
      "거래처가 입금 전에 취소했습니다. 승인된 카드 결제도 취소했습니다 — 카드사에 따라 며칠 걸릴 수 있습니다.",
    ],
    [
      copy.staffCanceledMail(N, "재고 없음", null),
      `[대런패키징] 주문이 취소되었습니다 — 주문 ${N}`,
      "담당자가 주문을 취소했습니다 — 사유: 재고 없음.",
    ],
    [
      copy.staffCanceledMail(N, "재고 없음", "transfer"),
      `[대런패키징] 주문이 취소되었습니다 — 주문 ${N}`,
      "담당자가 주문을 취소했습니다 — 사유: 재고 없음. 알려 주신 계좌로 환불해 드립니다.",
    ],
    [
      copy.staffCanceledMail(N, "재고 없음", "card"),
      `[대런패키징] 주문이 취소되었습니다 — 주문 ${N}`,
      "담당자가 주문을 취소했습니다 — 사유: 재고 없음. 카드 결제를 취소했습니다. 카드사에 따라 며칠 걸릴 수 있습니다.",
    ],
    [
      copy.cancelRequestDoneMail(N),
      `[대런패키징] 주문이 취소되었습니다 — 주문 ${N}`,
      "취소 요청을 처리했습니다.",
    ],
    [
      copy.claimRejectedMail(N, "반품", "기한 지남"),
      `[대런패키징] 반품 요청을 받지 못했습니다 — 주문 ${N}`,
      "담당자가 반품 요청을 거절했습니다 — 사유: 기한 지남",
    ],
    [
      copy.autoCanceledMail(N, "D"),
      `[대런패키징] 입금 기한이 지나 주문이 취소되었습니다 — 주문 ${N}`,
      "결제 기한 D까지 결제가 확인되지 않았습니다.",
    ],
    [
      copy.adminInviteMail({
        by: "가",
        name: "나",
        role: "운영자",
        hours: 72,
        link: "/invite#token=x",
        again: true,
      }),
      "[대런패키징 관리] 관리자로 초대되었습니다",
      "다시 보낸 초대 메일입니다 — 앞서 받은 링크는 쓸 수 없습니다.\n가님이 나님을 「운영자」(으)로 초대했습니다. 72시간 안에 이 링크에서 먼저 비밀번호를 정해 주십시오 — 비밀번호를 정하기 전에는 로그인할 수 없습니다: /invite#token=x",
    ],
  ]
  for (const [m, subject, body] of cases) {
    assert.equal(m.subject, subject)
    assert.equal(m.body, body)
  }
  // 제목은 번호로 끝나고 번호 뒤에 조사가 붙지 않는다(6차 고침 4)
  for (const [m] of cases)
    assert.doesNotMatch(m.subject, /[0-9][을를이가은는과와]/, m.subject)
})

test("견적 거절 → 메일 제목 「견적이 거절되었습니다 — <번호>」", async () => {
  const q = (await call(H, "GET", "/api/quotes/qt-01")).body
  const r = await admin(
    "/quotes/qt-01/reject",
    { reason: "단종된 품목입니다" },
    "mc-1"
  )
  assert.equal(r.status, 200, r.text)
  const mails = (await call(null, "GET", "/api/review/mails")).body as {
    subject: string
    body: string
  }[]
  const m = mails.find((x) => x.subject.includes("거절"))
  assert.ok(m, JSON.stringify(mails.map((x) => x.subject)))
  assert.equal(m.subject, `[대런패키징] 견적이 거절되었습니다 — ${q.number}`)
  assert.equal(
    m.body,
    "담당자가 견적 요청을 거절했습니다 — 사유: 단종된 품목입니다"
  )
})

test("메일 머리 「[대런패키징」는 src/mail-copy.ts에만(다시 흩어지지 않게)", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url))
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((f) => {
      const p = path.join(d, f)
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []
    })
  const stray = walk(root).filter(
    (p) =>
      !p.endsWith("mail-copy.ts") &&
      readFileSync(p, "utf8").includes("[대런패키징")
  )
  assert.deepEqual(stray, [])
})
