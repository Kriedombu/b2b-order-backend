// 어드민 연산 — 불변식마다 정상 하나 + 거절 하나(W5 A6). 판정 · 문구 전체는 어드민 판정 표(scripts/admin-smoke.mjs — 어드민 smoke-api.mjs를 백엔드로)가 잰다
// 여기서는 백엔드만 지킬 수 있는 것: 세션 · 역할 · 잠금 · 동시 명령(DB 줄 잠금) · 미리 보기 지문(표 잠금) · 시험 약속과 같은 규칙(CC-12) · 사용자 웹에 바로 보임
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, useShop } from "./shop-helpers.ts"

const { app, call, reset, sql } = await useShop()
const adminReset = async () => {
  const res = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(res.status, 204)
}
beforeEach(adminReset)

const SUPER = "admin@example.com"
const OPERATOR = "operator@example.com"
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** 견본 관리자 쿠키(검토 전용 로그인) */
async function login(email: string): Promise<string> {
  const res = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  })
  assert.equal(res.status, 204, `시험 로그인 ${email}`)
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}

/** 어드민 연산 하나 — cookie가 null이면 세션 없이 */
async function admin(
  cookie: string | null,
  method: string,
  path: string,
  body?: unknown,
  key?: string
) {
  const res = await app.request(`/api/admin${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    headers: res.headers,
    text,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다(모양은 어드민 판정 표가 잰다)
    body: (text ? parse(text) : null) as any,
  }
}

const orderRow = async (id: string) =>
  (
    await sql<
      {
        status: string
        pay_status: string
        paid_at: Date | null
        refunded_at: Date | null
      }[]
    >`select status, pay_status, paid_at, refunded_at from orders where id = ${id}`
  )[0]!

test("세션 — 어드민 연산은 admin_session만: 거래처 쿠키 401 · 어드민 쿠키 200 · 모든 응답 no-store", async () => {
  await reset()
  const customer = await call(H, "GET", "/api/me")
  assert.equal(customer.status, 200)
  const res = await app.request("/api/admin/me", {
    headers: {
      cookie: (
        await app.request("/api/review/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: H }),
        })
      ).headers
        .get("set-cookie")!
        .split(";")[0]!,
    },
  })
  assert.equal(res.status, 401)
  const me = await admin(await login(SUPER), "GET", "/me")
  assert.equal(me.status, 200)
  assert.equal(me.body.email, SUPER)
  assert.equal(me.headers.get("cache-control"), "no-store")
})

test("역할 — 운영자는 관리자 계정 · 감사 기록 403 · 최고 관리자는 200", async () => {
  const op = await login(OPERATOR)
  assert.equal((await admin(op, "GET", "/staff")).status, 403)
  assert.equal((await admin(op, "GET", "/audit")).status, 403)
  assert.equal((await admin(op, "GET", "/orders")).status, 200)
  const sup = await login(SUPER)
  assert.equal((await admin(sup, "GET", "/staff")).status, 200)
  assert.equal((await admin(sup, "GET", "/audit")).status, 200)
})

test("로그인 잠금 — 다섯 번 틀리면 맞는 비밀번호도 429 + Retry-After · 그 전에는 맞으면 204", async () => {
  const send = (password: string) =>
    admin(null, "POST", "/session", { email: SUPER, password })
  assert.equal((await send("틀림")).status, 401)
  assert.equal((await send("admin1234")).status, 204)
  for (let i = 0; i < 5; i++) await send("틀림")
  const locked = await send("admin1234")
  assert.equal(locked.status, 429)
  // 관리자 비밀번호 찾기는 범위 밖 — 없는 기능을 안내하지 않는다(W7 · 어드민 화면 문구와 같은 뜻)
  const lockedBody = locked.body as { detail: string }
  assert.match(lockedBody.detail, /최고 관리자에게 문의/)
  assert.doesNotMatch(lockedBody.detail, /비밀번호 찾기/)
  assert.ok(Number(locked.headers.get("retry-after")) > 0)
})

test("입금 확인 동시 두 번 — 하나만 200 · 다른 하나 409 NOT_AWAITING_TRANSFER · 결제 이력 한 줄(주문 줄 잠금)", async () => {
  const [a, b] = await Promise.all([login(SUPER), login(OPERATOR)])
  const rs = await Promise.all([
    admin(a, "POST", "/orders/or-01/confirm-transfer", undefined, "ct-a"),
    admin(b, "POST", "/orders/or-01/confirm-transfer", undefined, "ct-b"),
  ])
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409])
  assert.equal(
    rs.find((r) => r.status === 409)!.body.code,
    "NOT_AWAITING_TRANSFER"
  )
  const o = await orderRow("or-01")
  assert.equal(o.status, "paid")
  assert.equal(o.pay_status, "paid")
  const [h] = await sql<
    { n: number }[]
  >`select count(*)::int as n from order_history where order_id = 'or-01' and status = 'paid'`
  assert.equal(h!.n, 1)
})

test("상태 넘기기 — 화면이 본 상태(from)가 다르면 409 STATUS_CHANGED · 아무것도 안 바뀜 · 같으면 200", async () => {
  const me = await login(SUPER)
  const stale = await admin(me, "POST", "/orders/or-04/status", {
    to: "preparing",
    from: "awaiting_payment",
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, "STATUS_CHANGED")
  assert.equal((await orderRow("or-04")).status, "paid")
  const ok = await admin(me, "POST", "/orders/or-04/status", {
    to: "preparing",
    from: "paid",
  })
  assert.equal(ok.status, 200)
  assert.equal((await orderRow("or-04")).status, "preparing")
})

test("같은 규칙(CC-12) — 환불 완료는 시험 약속으로 해도 어드민으로 해도 refunded_at을 남긴다 · 환불 대기가 아니면 둘 다 409", async () => {
  await reset()
  const viaTest = await call(
    null,
    "POST",
    "/api/review/staff/orders/or-12/advance",
    {
      to: "refunded",
    }
  )
  assert.equal(viaTest.status, 204)
  const t = await orderRow("or-12")
  assert.equal(t.pay_status, "refunded")
  assert.ok(t.refunded_at)
  const again = await call(
    null,
    "POST",
    "/api/review/staff/orders/or-12/advance",
    {
      to: "refunded",
    }
  )
  assert.equal(again.status, 409)

  await reset()
  const me = await login(SUPER)
  const viaAdmin = await admin(me, "POST", "/orders/or-12/status", {
    to: "refunded",
  })
  assert.equal(viaAdmin.status, 200)
  const a = await orderRow("or-12")
  assert.equal(a.pay_status, "refunded")
  assert.ok(a.refunded_at)
  assert.equal(
    (await admin(me, "POST", "/orders/or-12/status", { to: "refunded" }))
      .status,
    409
  )
})

test("상품 올리기 — 미리 보기 뒤 상품이 바뀌면 반영 409 UPLOAD_STALE(아무것도 안 바뀜) · 다시 미리 보기면 반영 200", async () => {
  const me = await login(SUPER)
  const csv = (await admin(me, "GET", "/excel/products?q=BX-0103")).text
  const lines = csv.split("\r\n")
  const cells = lines[1]!.split(",")
  assert.equal(cells.length, 13)
  cells[9] = "99999" // 기본가
  lines[1] = cells.join(",")
  const edited = lines.join("\r\n")
  assert.notEqual(edited, csv)
  const first = await admin(me, "POST", "/excel/products/preview", {
    csv: edited,
  })
  assert.equal(first.status, 200)
  assert.equal(first.body.counts.update, 1)
  // 미리 보기 뒤 다른 곳에서 재고가 바뀐다(시험 약속 — 담당자 상품 고치기)
  assert.equal(
    (
      await call(null, "POST", "/api/review/staff/products", {
        productId: "bx-0103",
        stock: 7,
      })
    ).status,
    204
  )
  const stale = await admin(
    me,
    "POST",
    "/excel/products/apply",
    { token: first.body.token },
    "up-1"
  )
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, "UPLOAD_STALE")
  const price = async () =>
    (
      await sql<
        { list_price: number }[]
      >`select list_price from products where id = 'bx-0103'`
    )[0]!.list_price
  assert.notEqual(await price(), 99999)
  const second = await admin(me, "POST", "/excel/products/preview", {
    csv: edited,
  })
  const ok = await admin(
    me,
    "POST",
    "/excel/products/apply",
    { token: second.body.token },
    "up-2"
  )
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, { created: 0, updated: 1 })
  assert.equal(await price(), 99999)
})

test("계정 한꺼번에 읽기(N2-2) — 계정마다 하나씩 읽은 것과 같다(등급 · 권한 · 공급가)", async () => {
  const { loadAccount, loadAccounts } = await import("../src/shop/data.ts")
  const all = await loadAccounts(sql)
  const ids = await sql<{ id: string }[]>`select id from accounts order by id`
  assert.equal(all.size, ids.length)
  assert.ok(ids.length > 3)
  let priced = 0
  for (const { id } of ids) {
    const one = await loadAccount(sql, id)
    assert.deepEqual(all.get(id), one, id)
    if (one!.contractPrices.size) priced++
  }
  assert.ok(priced > 0, "공급가가 있는 계정이 대조에 들어간다")
})

test("값 상한(B04) — 기본가 · 재고가 상한을 넘으면 422(칸 오류 · 500 아님) · 그대로", async () => {
  const me = await login(SUPER)
  const row = async () =>
    (
      await sql<
        { list_price: number; stock_qty: number }[]
      >`select list_price, stock_qty from products where id = 'bx-0103'`
    )[0]!
  const before = await row()
  for (const body of [
    { listPrice: 2_147_483_648 },
    { listPrice: 1_000_000_001 },
    { stockQty: 2_147_483_648 },
  ]) {
    const r = await admin(me, "PATCH", "/products/bx-0103", body)
    assert.equal(r.status, 422, JSON.stringify(body))
  }
  assert.deepEqual(await row(), before)
  const ok = await admin(me, "PATCH", "/products/bx-0103", {
    listPrice: 1_000_000_000,
  })
  assert.equal(ok.status, 200)
})

test("수량 규칙 함께 바꾸기(D02) — 새 MOQ가 옛 단위의 배수가 아니어도 200 · 한 번에 저장 · 새 규칙에 안 맞으면 422(그대로)", async () => {
  const me = await login(SUPER)
  const rule = async () =>
    (
      await sql<
        { moq: number; step: number }[]
      >`select moq, step from products where id = 'bx-0210'`
    )[0]!
  assert.deepEqual(await rule(), { moq: 5, step: 5 })
  // 12는 옛 단위 5의 배수가 아니다 — 칸마다 UPDATE면 moq만 먼저 바뀐 행이 check에 걸렸다
  const ok = await admin(me, "PATCH", "/products/bx-0210", { moq: 12, step: 6 })
  assert.equal(ok.status, 200, ok.text)
  assert.deepEqual(await rule(), { moq: 12, step: 6 })
  const ok2 = await admin(me, "PATCH", "/products/bx-0210", { moq: 7, step: 1 })
  assert.equal(ok2.status, 200, ok2.text)
  assert.deepEqual(await rule(), { moq: 7, step: 1 })
  const bad = await admin(me, "PATCH", "/products/bx-0210", { moq: 7, step: 2 })
  assert.equal(bad.status, 422)
  assert.deepEqual(await rule(), { moq: 7, step: 1 })
})

test("배너 자리 — 옮기면 1..n이 빈틈없이 다시 매겨진다 · 범위 밖은 422(그대로)", async () => {
  const me = await login(SUPER)
  const before = (await admin(me, "GET", "/banners")).body as { id: string }[]
  const last = before.at(-1)!.id
  const bad = await admin(me, "PATCH", `/banners/${last}`, {
    position: before.length + 1,
  })
  assert.equal(bad.status, 422)
  const ok = await admin(me, "PATCH", `/banners/${last}`, { position: 1 })
  assert.equal(ok.status, 200)
  const rows = await sql<
    { id: string; position: number }[]
  >`select id, position from banners order by position`
  assert.deepEqual(
    rows.map((r) => r.position),
    rows.map((_, i) => i + 1)
  )
  assert.equal(rows[0]!.id, last)
})

test("0원 막기(C01) — 0원 상품이 생기는 할인율 422 · 견적 단가 0 422 · 그대로", async () => {
  const me = await login(SUPER)
  const rate = async () =>
    Number(
      (
        await sql<
          { discount_rate: string }[]
        >`select discount_rate from accounts where id = 'acc-dawon'`
      )[0]!.discount_rate
    )
  const before = await rate()
  const bad = await admin(
    me,
    "POST",
    "/accounts/acc-dawon/pricing",
    { expectedPricingVersion: 1, discountRate: 0.9999 },
    "pr-1"
  )
  assert.equal(bad.status, 422, bad.text)
  assert.equal(bad.body.errors[0].field, "discountRate")
  assert.equal(await rate(), before)
  const ok = await admin(
    me,
    "POST",
    "/accounts/acc-dawon/pricing",
    { expectedPricingVersion: 1, discountRate: 0.1 },
    "pr-2"
  )
  assert.equal(ok.status, 200, ok.text)
  const q = await admin(me, "GET", "/quotes/qt-01")
  const line = q.body.lines[0].productId as string
  const zero = await admin(
    me,
    "POST",
    "/quotes/qt-01/offer",
    {
      lines: [{ productId: line, quotedPackPrice: 0 }],
      validUntil: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    },
    "qo-1"
  )
  assert.equal(zero.status, 422, zero.text)
})

test("배너 노출 수(D03) — 노출이 3개면 넷째를 노출로 더하거나 켜면 422(그대로) · 하나 숨기면 켜진다", async () => {
  const me = await login(SUPER)
  const list = async () =>
    (await admin(me, "GET", "/banners")).body as {
      id: string
      visible: boolean
    }[]
  const before = await list()
  assert.equal(before.filter((x) => x.visible).length, 3)
  const hidden = before.find((x) => !x.visible)!.id
  const add = await admin(
    me,
    "POST",
    "/banners",
    { title: "넷째", href: "/products", visible: true },
    "bn-4"
  )
  assert.equal(add.status, 422, add.text)
  const on = await admin(me, "PATCH", `/banners/${hidden}`, { visible: true })
  assert.equal(on.status, 422)
  assert.deepEqual(await list(), before)
  const shown = before.find((x) => x.visible)!.id
  assert.equal(
    (await admin(me, "PATCH", `/banners/${shown}`, { visible: false })).status,
    200
  )
  assert.equal(
    (await admin(me, "PATCH", `/banners/${hidden}`, { visible: true })).status,
    200
  )
})

test("운영 설정 — 바꾸면 사용자 웹 설정에 바로(입금 계좌) · 범위 밖이면 422 · 그대로", async () => {
  const me = await login(SUPER)
  const bad = await admin(me, "PATCH", "/settings", {
    transferDeadlineDays: 15,
  })
  assert.equal(bad.status, 422)
  const ok = await admin(me, "PATCH", "/settings", {
    depositAccount: {
      bank: "국민은행",
      number: "123-456-789",
      holder: "대런패키징",
    },
  })
  assert.equal(ok.status, 200)
  const shop = await call(null, "GET", "/api/settings")
  assert.equal(shop.body.depositAccount.bank, "국민은행")
  assert.equal(shop.body.transferDeadlineDays, ok.body.transferDeadlineDays)
})

test("주문 내려받기 — 개인정보라 운영자 403 · 비밀번호 틀리면 422 · 맞으면 CSV(BOM · 받는 분) · 감사 기록", async () => {
  assert.equal(
    (
      await admin(await login(OPERATOR), "POST", "/excel/orders", {
        password: "operator1234",
      })
    ).status,
    403
  )
  const me = await login(SUPER)
  const wrong = await admin(me, "POST", "/excel/orders", { password: "틀림" })
  assert.equal(wrong.status, 422)
  const count = async () =>
    (
      await sql<
        { n: number }[]
      >`select count(*)::int as n from audit_log where action = 'excel.orders'`
    )[0]!.n
  const before = await count()
  const ok = await admin(me, "POST", "/excel/orders", { password: "admin1234" })
  assert.equal(ok.status, 200)
  assert.match(ok.headers.get("content-type") ?? "", /^text\/csv/)
  // Response.text()는 BOM을 떼어 읽는다 — 바이트로 본다(엑셀이 UTF-8로 열게 하는 첫머리 EF BB BF)
  const raw = await app.request("/api/admin/excel/orders", {
    method: "POST",
    headers: { cookie: me, "content-type": "application/json" },
    body: JSON.stringify({ password: "admin1234" }),
  })
  const bytes = new Uint8Array(await raw.arrayBuffer())
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf])
  assert.ok(ok.text.startsWith("주문번호,"))
  assert.match(ok.text, /받는 분/)
  assert.equal(await count(), before + 2)
})

test("사업자등록증 응답 — 잠금 CSP(sandbox · frame-ancestors · base-uri · form-action — 어드민 next.config.ts와 같은 값 · BE-01) · 세션 없이 401", async () => {
  assert.equal(
    (await admin(null, "GET", "/signups/acc-saebom/biz-cert")).status,
    401
  )
  const r = await admin(
    await login(SUPER),
    "GET",
    "/signups/acc-saebom/biz-cert"
  )
  assert.equal(r.status, 200)
  assert.equal(r.headers.get("content-disposition"), "inline")
  const csp = (r.headers.get("content-security-policy") ?? "")
    .split(";")
    .map((x) => x.trim())
  for (const d of [
    "default-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "sandbox",
  ])
    assert.ok(csp.includes(d), `CSP에 ${d}`)
})

test("리셋과 겹친 요청 — 5xx 없음(리셋은 DELETE — TRUNCATE면 읽기 요청과 교착 · 어드민 W5 간헐 500)", async () => {
  // 실제 HTTP 서버로(게이트처럼 요청마다 따로 — 옛 코드(TRUNCATE)를 그대로 넣으면 3번 다 빨강 · 2026-10-26) · 연결 묶음은 시험 DB 그대로(stop을 부르지 않는다)
  const { start } = await import("../src/server.ts")
  const { server, url } = await start(0)
  const end = Date.now() + 6000
  const bad: string[] = []
  const send = async (
    what: string,
    method: string,
    path: string,
    init: RequestInit = {}
  ) => {
    const r = await fetch(url + path, { method, ...init })
    await r.arrayBuffer()
    if (r.status >= 500) bad.push(`${what} ${r.status}`)
    return r
  }
  const resets = async () => {
    while (Date.now() < end) {
      await send("reset", "POST", "/api/review/reset")
      await send("admin reset", "POST", "/api/admin/review/reset")
    }
  }
  const reads = async () => {
    while (Date.now() < end) {
      const r = await send("login", "POST", "/api/admin/review/login", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: SUPER }),
      })
      const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
      for (const p of ["/me", "/orders", "/signups"])
        await send(p, "GET", `/api/admin${p}`, { headers: { cookie } })
      await send("products", "GET", "/api/products")
    }
  }
  try {
    await Promise.all([resets(), ...Array.from({ length: 6 }, reads)])
  } finally {
    await new Promise<void>((done) => server.close(() => done()))
  }
  assert.deepEqual(bad, [])
})

test("검토 상태 pg_fail · pg_down(카드 · 검토 모드만 — 어드민 목과 같다) — 카드 환불 완료가 409 PG_CANCEL_FAILED · 502 PG_UNAVAILABLE · 그대로 · 머리글이 없으면 200", async () => {
  const me = await login(SUPER)
  const move = async (to: string, state?: string) => {
    const r = await app.request("/api/admin/orders/or-11/status", {
      method: "POST",
      headers: {
        cookie: me,
        "content-type": "application/json",
        ...(state ? { "x-review-state": state } : {}),
      },
      body: JSON.stringify({ to }),
    })
    return {
      status: r.status,
      body: (await r.json()) as Record<string, unknown>,
    }
  }
  assert.equal((await move("returned")).status, 200)
  const fail = await move("refunded", "pg_fail")
  assert.equal(fail.status, 409)
  assert.equal(fail.body.code, "PG_CANCEL_FAILED")
  assert.equal(fail.body.paymentStatus, "refund_pending")
  const down = await move("refunded", "pg_down")
  assert.equal(down.status, 502)
  assert.equal(down.body.code, "PG_UNAVAILABLE")
  assert.equal((await orderRow("or-11")).pay_status, "refund_pending")
  assert.equal((await move("refunded")).status, 200)
  assert.equal((await orderRow("or-11")).pay_status, "refunded")
})
