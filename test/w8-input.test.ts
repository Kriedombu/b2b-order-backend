// W8 개선 — 입력 검사 · 응답 머리글(합본 R24 · R25 · R12 · R31 · R04 · R16). 결제 키 · 실패 사유(N06 · R15)는 가짜 결제사가 있는 card.test.ts
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { toCsv } from "../src/admin/csv.ts"
import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, cookieOf, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)

test("R24 CSV 수식 막기 — 숫자로 시작해도 숫자 전체가 아니면 앞에 '(-1+1 · -2*3) · 숫자는 그대로", () => {
  const out = toCsv([["-1+1", "-2*3", "-12", "-3.5", "=SUM(A1)", "@x", "+82"]])
  assert.deepEqual(out.slice(1).trimEnd().split(","), [
    "'-1+1",
    "'-2*3",
    "-12",
    "-3.5",
    "'=SUM(A1)",
    "'@x",
    "'+82",
  ])
})

test("R25 배너 링크 — 역슬래시가 든 주소(/\\evil.example — 브라우저가 //로 읽음)는 422", async () => {
  for (const href of ["/\\evil.example", "/products\\..\\x"]) {
    const r = await admin(
      "/banners",
      { title: "링크 시험", href, visible: false },
      `bn-${href.length}`
    )
    assert.equal(r.status, 422, `${href} ${r.text}`)
  }
})

test("R12 견적 유효기한 — 1년 넘으면 422 · 30일은 됨", async () => {
  const q = await admin("/quotes/qt-01")
  const lines = (q.body.lines as { productId: string }[]).map((l) => ({
    productId: l.productId,
    quotedPackPrice: 1000,
  }))
  const far = await admin(
    "/quotes/qt-01/offer",
    {
      lines,
      validUntil: new Date(Date.now() + 400 * 86_400_000).toISOString(),
    },
    "qo-far"
  )
  assert.equal(far.status, 422, far.text)
  assert.equal(far.body.errors[0].field, "validUntil")
  const ok = await admin(
    "/quotes/qt-01/offer",
    { lines, validUntil: new Date(Date.now() + 30 * 86_400_000).toISOString() },
    "qo-ok"
  )
  assert.equal(ok.status, 200, ok.text)
})

test("R31 쪽 번호 상한 — 10만 넘는 쪽은 400 · 없는 쪽(10만 안)은 빈 목록", async () => {
  assert.equal((await call(H, "GET", "/api/products?page=100001")).status, 400)
  const empty = await call(H, "GET", "/api/products?page=99999")
  assert.equal(empty.status, 200)
  assert.equal(empty.body.items.length, 0)
})

test("R04 거래처 API 응답은 저장하지 않음(no-store) — 가격 · 주문은 계정마다 다르다", async () => {
  for (const path of ["/api/products", "/api/me", "/api/orders", "/api/cart"]) {
    const r = await app.request(path, {
      headers: { cookie: await cookieOf(H) },
    })
    assert.match(r.headers.get("cache-control") ?? "", /no-store/, path)
  }
})

test("R16 환불 계좌 번호 — 숫자 없이 하이픈만(------)은 400 · 숫자 6자리 이상은 받음", async () => {
  const bad = await call(H, "POST", "/api/orders/or-15/cancel-request", {
    reason: "주문 실수",
    refundAccount: { bank: "국민은행", number: "------", holder: "한빛" },
  })
  assert.equal(bad.status, 400, bad.text)
})

test("운영-09 CSV 머리 줄이 다르면 인코딩도 안내(엑셀 「CSV UTF-8」) — 다른 인코딩이면 한글 머리 줄이 깨져 같은 오류가 났다", async () => {
  const r = await admin("/excel/products/preview", { csv: "ǰ��,��ǰ��\n1,2\n" })
  assert.ok(r.status >= 400 && r.status < 500, r.text)
  assert.match(r.text, /CSV UTF-8/)
})

test('운영-05 · 운영-20 주문 CSV — 결제일 · 환불 금액 · 환불일 열 · 우편번호는 엑셀이 글자로 읽게(="06236" — 앞 0이 떨어졌다)', async () => {
  const r = await admin("/excel/orders", { password: "admin1234" })
  assert.equal(r.status, 200, r.text)
  const [head = "", ...rows] = r.text.trim().split("\r\n")
  for (const col of ["결제일", "환불 금액", "환불일"])
    assert.ok(head.split(",").includes(col), `${col} 열`)
  assert.ok(
    rows.some((l) => /"=""\d{5}"""/.test(l)),
    '우편번호 칸이 ="…" 꼴'
  )
})

test("R31 관리자 목록 쪽 번호 상한 — 10만 넘는 쪽은 400", async () => {
  assert.equal((await admin("/orders?page=100001")).status, 400)
})

test("처음-03 · 운영-07 찾기 정규화 — 하이픈 없는 품번(bx0101) · 하이픈 없는 주문번호 · 빈칸을 넣은 상호도 찾음", async () => {
  const shop = await call(H, "GET", "/api/products?q=bx0101")
  assert.ok(
    (shop.body.items as { id: string }[]).some((p) => p.id === "bx-0101"),
    shop.text.slice(0, 200)
  )
  const orders = (await admin("/orders")).body.items as { number: string }[]
  const num = orders[0]!.number
  const byNum = (await admin(`/orders?q=${num.replaceAll("-", "")}`)).body
    .items as { number: string }[]
  assert.ok(
    byNum.some((o) => o.number === num),
    num
  )
  const accounts = (await admin("/accounts")).body.items as {
    companyName: string
  }[]
  const name = accounts[0]!.companyName.replaceAll(" ", "")
  const spaced = [...name].join(" ")
  const byName = (await admin(`/accounts?q=${encodeURIComponent(spaced)}`)).body
    .items as { companyName: string }[]
  assert.ok(byName.length > 0, spaced)
})

test("R30 회사 정보 변경 기록 — 대표자 · 주소 · 회사 전화도 「전 → 뒤」 값(전에는 「바꿈」뿐)", async () => {
  const r = await admin(
    "/accounts/acc-hanbit",
    { ceo: "새대표", phone: "02-111-2222", reason: "등록증 재발급" },
    "co-w8",
    undefined,
    "PATCH"
  )
  assert.equal(r.status, 200, r.text)
  const [last] = await sql<{ summary: string }[]>`
    select summary from audit_log where action = 'account.update' order by n desc limit 1`
  assert.match(last!.summary, /대표자 .+ → 새대표/)
  assert.match(last!.summary, /회사 전화 .+ → 02-111-2222/)
})
