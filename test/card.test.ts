// A5 카드(토스페이먼츠) — 가짜 토스 서버(TOSS_API_BASE)로 잰다. 실제 토스를 부르지 않는다
// 시험 결제(검토 모드 · paymentKey 없음) · 승인(인증 머리글 · 멱등 키 · orderId = 주문 번호) · 토스 거절 → 결제 실패 · A39 확정 실패 → 자동 취소 · 담당자 취소 완료 → PG 취소
import assert from "node:assert/strict"
import { type IncomingMessage, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { after, beforeEach, test } from "node:test"

import { H, SHIP } from "./shop-helpers.ts"

type Seen = {
  path: string
  auth: string
  idem: string
  body: Record<string, unknown>
}
const seen: Seen[] = []
let reply: { status: number; body: object } = {
  status: 200,
  body: { status: "DONE" },
}
const fake = createServer((req: IncomingMessage, res) => {
  let raw = ""
  req.on("data", (c: Buffer) => (raw += c.toString()))
  req.on("end", () => {
    seen.push({
      path: req.url ?? "",
      auth: req.headers.authorization ?? "",
      idem: String(req.headers["idempotency-key"] ?? ""),
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    })
    res.writeHead(reply.status, { "content-type": "application/json" })
    res.end(JSON.stringify(reply.body))
  })
})
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r))
after(() => fake.close())
process.env.TOSS_API_BASE = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
process.env.TOSS_SECRET_KEY = "test_sk_fake_for_tests"

const { useShop } = await import("./shop-helpers.ts")
const { app, call, reset, sql, agreed } = await useShop()
beforeEach(async () => {
  await reset()
  seen.length = 0
  reply = { status: 200, body: { status: "DONE" } }
})

/** 한빛 카드 주문 하나(장바구니를 주문 가능하게 만든 뒤) */
async function cardOrder() {
  await call(H, "POST", "/api/cart/lines/ml-0310/remove")
  await call(H, "POST", "/api/cart/lines/tp-0299/remove")
  const cart = (await call(H, "GET", "/api/cart")).body
  const total = cart.totals.total
  const o = await call(H, "POST", "/api/orders", {
    source: { kind: "cart" },
    // 주문서가 본 줄(1.7.0 expectedLines)
    expectedLines: cart.lines.map(
      (l: {
        product: { id: string; price: { packPrice: number } | null }
        quantity: number
      }) => ({
        productId: l.product.id,
        quantity: l.quantity,
        packPrice: l.product.price?.packPrice ?? 0,
      })
    ),
    shipping: SHIP,
    payMethod: "card",
    agreements: await agreed(),
    expectedTotal: total,
  })
  assert.equal(o.status, 201)
  return o.body as { id: string; number: string; total: number }
}
const confirm = (id: string, body: object) =>
  call(H, "POST", `/api/orders/${id}/payments/confirm`, body)
const row = async (id: string) =>
  (
    await sql<
      {
        status: string
        pay_status: string
        pay_key: string | null
        fail_reason: string | null
      }[]
    >`select status, pay_status, pay_key, fail_reason from orders where id = ${id}`
  )[0]!

test("결제 시작 — 결제 창 주소 · 금액 / 시험 결제(검토 모드 · paymentKey 없음)는 PG를 부르지 않고 결제 완료", async () => {
  const o = await cardOrder()
  const start = await call(H, "POST", `/api/orders/${o.id}/payments`)
  assert.deepEqual(start.body, {
    checkoutUrl: `/checkout/pay/${o.id}`,
    amount: o.total,
  })
  const r = await confirm(o.id, { result: "success", amount: o.total })
  assert.equal(r.status, 200)
  assert.equal(r.body.status, "paid")
  assert.equal(seen.length, 0)
})

test("승인(정상) — 토스에 Basic(키 + 콜론) · 멱등 키 · orderId = 주문 번호 · 금액 / 결제 키를 남긴다", async () => {
  const o = await cardOrder()
  const r = await confirm(o.id, {
    result: "success",
    paymentKey: "pk_ok_1",
    amount: o.total,
  })
  assert.equal(r.body.payment.status, "paid")
  const s = seen[0]!
  assert.equal(s.path, "/v1/payments/confirm")
  assert.equal(
    s.auth,
    `Basic ${Buffer.from("test_sk_fake_for_tests:").toString("base64")}`
  )
  assert.equal(s.idem, "confirm-pk_ok_1")
  assert.deepEqual(s.body, {
    paymentKey: "pk_ok_1",
    orderId: o.number,
    amount: o.total,
  })
  assert.equal((await row(o.id)).pay_key, "pk_ok_1")
})

test("토스가 거절(거절) — 결제 실패 · 사유는 토스 문구 · 주문은 입금 대기(다시 결제)", async () => {
  const o = await cardOrder()
  reply = {
    status: 400,
    body: { code: "REJECT_CARD_COMPANY", message: "카드사에서 거절했습니다." },
  }
  const r = await confirm(o.id, {
    result: "success",
    paymentKey: "pk_bad",
    amount: o.total,
  })
  assert.equal(r.status, 200)
  assert.equal(r.body.status, "awaiting_payment")
  assert.equal(r.body.payment.status, "failed")
  assert.equal(r.body.payment.failReason, "카드사에서 거절했습니다.")
  assert.ok(r.body.actions.includes("pay_card"))
})

test("승인 결과를 모름(토스 5xx · 닿지 못함) — 결제 실패로 적지 않고 500 · 주문 그대로 / 같은 결제 키로 다시 확인하면 같은 멱등 키로 승인(두 번 결제 없음)", async () => {
  const o = await cardOrder()
  reply = {
    status: 500,
    body: {
      code: "FAILED_INTERNAL_SYSTEM_PROCESSING",
      message: "잠시 뒤 다시",
    },
  }
  const r = await confirm(o.id, {
    result: "success",
    paymentKey: "pk_unknown",
    amount: o.total,
  })
  assert.equal(r.status, 500)
  const mid = await row(o.id)
  assert.equal(mid.status, "awaiting_payment")
  assert.equal(mid.pay_status, "pending")
  assert.equal(mid.fail_reason, null)
  reply = { status: 200, body: { status: "DONE" } }
  const again = await confirm(o.id, {
    result: "success",
    paymentKey: "pk_unknown",
    amount: o.total,
  })
  assert.equal(again.status, 200)
  assert.equal(again.body.payment.status, "paid")
  assert.deepEqual(
    seen.map((x) => x.idem),
    ["confirm-pk_unknown", "confirm-pk_unknown"]
  )
})

test("우리 설정 잘못(틀린 키 401 UNAUTHORIZED_KEY) — 결제 실패로 적지 않고 500 · 주문 그대로 · 토스 문구가 거래처에 가지 않는다(W6 재검토 실측)", async () => {
  const o = await cardOrder()
  reply = {
    status: 401,
    body: {
      code: "UNAUTHORIZED_KEY",
      message: "인증되지 않은 시크릿 키 혹은 클라이언트 키 입니다.",
    },
  }
  const r = await confirm(o.id, {
    result: "success",
    paymentKey: "pk_setup",
    amount: o.total,
  })
  assert.equal(r.status, 500)
  const mid = await row(o.id)
  assert.deepEqual(
    [mid.status, mid.pay_status, mid.fail_reason],
    ["awaiting_payment", "pending", null]
  )
})

test("A39 — 승인 뒤 주문 확정이 실패하면 그 결제를 자동 취소하고 주문은 그대로", async () => {
  const o = await cardOrder()
  // 시험 DB에서만 — 이 주문의 「결제 완료」 이력 줄을 막아 확정을 실패시킨다
  await sql.unsafe(`create or replace function test_boom() returns trigger language plpgsql as
    $$ begin if new.order_id = '${o.id}' and new.status = 'paid' then raise exception 'boom'; end if; return new; end $$`)
  await sql`create trigger test_boom before insert on order_history for each row execute function test_boom()`
  try {
    const r = await confirm(o.id, {
      result: "success",
      paymentKey: "pk_undo",
      amount: o.total,
    })
    assert.equal(r.status, 500)
    assert.deepEqual(
      seen.map((s) => s.path),
      ["/v1/payments/confirm", "/v1/payments/pk_undo/cancel"]
    )
    assert.equal(seen[1]!.idem, "undo-pk_undo")
    const after = await row(o.id)
    assert.deepEqual(
      [after.status, after.pay_status],
      ["awaiting_payment", "pending"]
    )
  } finally {
    await sql`drop trigger test_boom on order_history`
    await sql`drop function test_boom()`
  }
})

test("담당자 취소 완료(카드 · 결제 완료 · 시험 약속) — 받지 않음 409 PG_CANCEL_FAILED(우리 문구 · 토스 문구 없음) · 답하지 않음 502 PG_UNAVAILABLE · 둘 다 아무것도 안 바뀜 · 이미 취소됨은 성공 · 같은 멱등 키", async () => {
  const o = await cardOrder()
  await confirm(o.id, {
    result: "success",
    paymentKey: "pk_c",
    amount: o.total,
  })
  await call(H, "POST", `/api/orders/${o.id}/cancel-request`, {
    reason: "주문 취소합니다",
  })
  seen.length = 0
  const advance = () =>
    call(null, "POST", `/api/review/staff/orders/${o.id}/advance`, {
      to: "canceled",
    })
  reply = {
    status: 403,
    body: { code: "EXCEED_MAX_REFUND_DUE", message: "토스 원문 사유" },
  }
  const refused = await advance()
  assert.equal(refused.status, 409)
  assert.equal(refused.body.code, "PG_CANCEL_FAILED")
  assert.match(refused.body.detail, /환불할 수 있는 기간이 지났습니다/)
  assert.doesNotMatch(refused.text, /토스 원문 사유|EXCEED_MAX_REFUND_DUE/)
  assert.equal((await row(o.id)).status, "cancel_requested")
  reply = { status: 500, body: { code: "COMMON_ERROR", message: "x" } }
  const down = await advance()
  assert.equal(down.status, 502)
  assert.equal(down.body.code, "PG_UNAVAILABLE")
  assert.equal((await row(o.id)).status, "cancel_requested")
  reply = {
    status: 400,
    body: { code: "ALREADY_CANCELED_PAYMENT", message: "이미 취소된 결제" },
  }
  assert.equal((await advance()).status, 204)
  assert.deepEqual(
    seen.map((s) => [s.path, s.idem]),
    Array.from({ length: 3 }, () => [
      "/v1/payments/pk_c/cancel",
      `cancel-${o.id}`,
    ])
  )
  const after = await row(o.id)
  assert.deepEqual([after.status, after.pay_status], ["canceled", "canceled"])
})

test("어드민 취소 완료(카드) — 409 PG_CANCEL_FAILED는 주문 지금 값을 싣고 기억하지 않는다(같은 Idempotency-Key로 다시 → PG를 다시 부름 → 200) · 우리 설정 잘못(틀린 키)은 500", async () => {
  const o = await cardOrder()
  await confirm(o.id, {
    result: "success",
    paymentKey: "pk_a",
    amount: o.total,
  })
  await call(H, "POST", `/api/orders/${o.id}/cancel-request`, {
    reason: "주문 취소합니다",
  })
  seen.length = 0
  const cookieRes = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com" }),
  })
  assert.equal(cookieRes.status, 204)
  const cookie = (cookieRes.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  const status = async () => {
    const r = await app.request(`/api/admin/orders/${o.id}/status`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        "Idempotency-Key": "k-pg",
      },
      body: JSON.stringify({ to: "canceled" }),
    })
    const text = await r.text()
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(text) as Record<string, unknown>
    } catch {
      body = { text }
    }
    return { status: r.status, body }
  }
  reply = {
    status: 403,
    body: { code: "NOT_CANCELABLE_PAYMENT", message: "x" },
  }
  const refused = await status()
  assert.equal(refused.status, 409)
  assert.equal(refused.body.code, "PG_CANCEL_FAILED")
  assert.equal(refused.body.orderStatus, "cancel_requested")
  assert.equal(refused.body.paymentStatus, "paid")
  reply = { status: 401, body: { code: "UNAUTHORIZED_KEY", message: "x" } }
  assert.equal((await status()).status, 500)
  reply = { status: 200, body: { status: "CANCELED" } }
  const ok = await status()
  assert.equal(ok.status, 200)
  assert.equal(
    seen.length,
    3,
    "거절 · 설정 잘못은 기억하지 않아 같은 키로 다시 PG를 부른다"
  )
  assert.equal((await row(o.id)).status, "canceled")
})

test("반품 환불(카드 · 결제 완료 → 출고 → 반품 완료 → 환불 완료 · H-5) — PG 취소로 돈을 돌려준다(멱등 키 refund-<주문>) · 받지 않으면 409 PG_CANCEL_FAILED · 환불 대기 그대로", async () => {
  const o = await cardOrder()
  await confirm(o.id, {
    result: "success",
    paymentKey: "pk_r",
    amount: o.total,
  })
  const staff = (body: object) =>
    call(null, "POST", `/api/review/staff/orders/${o.id}/advance`, body)
  assert.equal((await staff({ to: "preparing" })).status, 204)
  assert.equal(
    (
      await staff({
        to: "shipped",
        shipment: { carrier: "CJ대한통운", trackingNo: "123456789012" },
      })
    ).status,
    204
  )
  const req = await call(H, "POST", `/api/orders/${o.id}/return-request`, {
    reason: "규격이 달라 반품합니다",
  })
  assert.equal(req.status, 200)
  assert.equal((await staff({ to: "returned" })).status, 204)
  assert.equal((await row(o.id)).pay_status, "refund_pending")
  seen.length = 0
  reply = {
    status: 400,
    body: {
      code: "NOT_CANCELABLE_PAYMENT",
      message: "취소할 수 없는 결제입니다.",
    },
  }
  const refused = await staff({ to: "refunded" })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.code, "PG_CANCEL_FAILED")
  assert.equal((await row(o.id)).pay_status, "refund_pending")
  reply = { status: 200, body: { status: "CANCELED" } }
  assert.equal((await staff({ to: "refunded" })).status, 204)
  assert.deepEqual(
    seen.map((x) => [x.path, x.idem]),
    [
      ["/v1/payments/pk_r/cancel", `refund-${o.id}`],
      ["/v1/payments/pk_r/cancel", `refund-${o.id}`],
    ]
  )
  assert.equal((await row(o.id)).pay_status, "refunded")
})

test("N06 결제 키 꼴 — 한글 · 빈칸이 든 paymentKey는 400(결제사를 부르지 않음 · 전에는 머리글에 실어 500)", async () => {
  const o = await cardOrder()
  const r = await confirm(o.id, {
    result: "success",
    amount: o.total,
    paymentKey: "가짜 결제키",
  })
  assert.equal(r.status, 400, r.text)
  assert.equal(seen.length, 0)
})

test("R15 결제 실패 사유 — 200자에서 자름(결제 창 실패 주소의 message가 그대로 들어왔다 · 2,003자 실측)", async () => {
  const o = await cardOrder()
  const r = await confirm(o.id, {
    result: "fail",
    amount: o.total,
    failReason: "가".repeat(3000),
  })
  assert.ok(r.status < 500, r.text)
  const saved = (await row(o.id)).fail_reason ?? ""
  assert.ok(saved.length <= 200, `저장 길이 ${saved.length}`)
})

test("영수증 주소(단골-15) — 승인 응답의 receipt.url을 결제에", async () => {
  const o = await cardOrder()
  reply = {
    status: 200,
    body: {
      status: "DONE",
      receipt: { url: "https://dashboard.tosspayments.com/receipt/abc" },
    },
  }
  const r = await confirm(o.id, {
    result: "success",
    amount: o.total,
    paymentKey: "tgen_receipt_1",
  })
  assert.equal(r.status, 200, r.text)
  assert.equal(
    r.body.payment.receiptUrl,
    "https://dashboard.tosspayments.com/receipt/abc"
  )
})

test("영수증 주소 꼴 — https 주소만(javascript: · http · 없음 · receipt null은 null)", async () => {
  const { receiptOf } = await import("../src/pg.ts")
  assert.equal(
    receiptOf({ receipt: { url: "https://x.example/r" } }),
    "https://x.example/r"
  )
  for (const data of [
    { receipt: { url: "javascript:alert(1)" } },
    { receipt: { url: "http://x.example/r" } },
    { receipt: null },
    {},
    null,
  ])
    assert.equal(receiptOf(data), null)
})
