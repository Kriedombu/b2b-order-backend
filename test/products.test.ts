// 얇은 한 줄 — 조회(상품 목록 · 상세 · 분류) · 세션. 불변식마다 정상 1 + 거절 1(W5 1의 꼴을 W4b 연산에 먼저)
// 기대값은 목 데이터 이야기(사용자 웹 lib/mock/fixtures/build.mjs)와 판정 표(사용자 웹 scripts/check-flow.mjs)에서 왔다
import assert from "node:assert/strict"
import { before, test } from "node:test"

import { readFixture } from "../src/seed.ts"
import { D, H, PENDING, useShop } from "./shop-helpers.ts"

const { app, call, reset, sql } = await useShop()
before(reset)

test("손님 · 승인 대기는 가격 null(A1 · A2) / 거래처는 열린 상품만 · 가격 있음(A4 · A5)", async () => {
  const guest = await call(null, "GET", "/api/products?size=48")
  assert.equal(guest.status, 200)
  assert.equal(guest.body.total, 24)
  assert.ok(guest.body.items.every((p: { price: unknown }) => p.price === null))
  const pending = await call(PENDING, "GET", "/api/products?size=48")
  assert.ok(
    pending.body.items.every((p: { price: unknown }) => p.price === null)
  )
  const hanbit = await call(H, "GET", "/api/products?size=48")
  assert.equal(hanbit.body.total, 23)
  assert.ok(
    !hanbit.body.items.some((p: { id: string }) => p.id === "gl-0810"),
    "닫힌 gl-0810"
  )
})

test("가격 순서(A5) · 할인가 끝수 버림(A38) — 상품별 공급가 · 할인가 · 기본가", async () => {
  const contract = await call(H, "GET", "/api/products/bx-0101")
  assert.deepEqual(contract.body.price, { packPrice: 21600, unitPrice: 432 })
  const discounted = await call(H, "GET", "/api/products/bd-0705")
  assert.deepEqual(discounted.body.price, { packPrice: 14568, unitPrice: 1456 })
  const list = await call(D, "GET", "/api/products/bx-0103")
  assert.deepEqual(list.body.price, { packPrice: 27000, unitPrice: 900 })
})

test("열리지 않은 상품을 주소로 열면 404 PRODUCT_NOT_OFFERED · 없는 상품 PRODUCT_NOT_FOUND(problem+json)", async () => {
  const closed = await call(D, "GET", "/api/products/cs-0401")
  assert.equal(closed.status, 404)
  assert.equal(closed.body.code, "PRODUCT_NOT_OFFERED")
  assert.match(closed.type, /application\/problem\+json/)
  assert.equal(closed.body.type, "/problems/product-not-found")
  const none = await call(null, "GET", "/api/products/nope")
  assert.equal(none.body.code, "PRODUCT_NOT_FOUND")
})

test("재고가 MOQ보다 적으면 「없음」(B01) — 상세 · 목록 표시 out · 재고 있음 필터에서 빠짐 · MOQ와 같으면 다시 보임", async () => {
  const staff = async (stock: number) =>
    assert.equal(
      (
        await call(null, "POST", "/api/review/staff/products", {
          productId: "bx-0210",
          stock,
        })
      ).status,
      204
    )
  const inStockIds = async () =>
    (await call(H, "GET", "/api/products?inStock=true&size=48")).body.items.map(
      (p: { id: string }) => p.id
    ) as string[]
  try {
    await staff(3) // MOQ 5
    assert.equal(
      (await call(H, "GET", "/api/products/bx-0210")).body.stock,
      "out"
    )
    assert.ok(!(await inStockIds()).includes("bx-0210"))
    await staff(5)
    assert.notEqual(
      (await call(H, "GET", "/api/products/bx-0210")).body.stock,
      "out"
    )
    assert.ok((await inStockIds()).includes("bx-0210"))
  } finally {
    await reset()
  }
})

test("조회 조건 — 정렬 · 쪽 크기 · 분류가 틀리면 400 / 검색은 대소문자 무시(A43)", async () => {
  for (const q of [
    "sort=cheap",
    "size=49",
    "category=nowhere",
    "page=0",
    "size=abc",
  ]) {
    const r = await call(null, "GET", `/api/products?${q}`)
    assert.equal(r.status, 400, q)
    assert.equal(r.body.code, "BAD_REQUEST", q)
  }
  const r = await call(null, "GET", "/api/products?q=bx-01&sort=sku")
  assert.deepEqual(
    r.body.items.map((p: { sku: string }) => p.sku),
    ["BX-0101", "BX-0103", "BX-0105"]
  )
})

test("품번순 = 목과 같은 순서(JS localeCompare) · 손님 가격순은 추천순으로 대신", async () => {
  const f = readFixture()
  const want = f.products
    // 손님에게는 「고른 거래처만」 상품이 숨는다(1.10.0 · 결정 ④ — tp-0330 다온만)
    .filter((p) => !p.discontinued && p.audience !== "selected")
    .map((p) => p.sku)
    .sort((a, b) => a.localeCompare(b))
  const r = await call(null, "GET", "/api/products?sort=sku&size=48")
  assert.deepEqual(
    r.body.items.map((p: { sku: string }) => p.sku),
    want
  )
  const byPrice = await call(
    null,
    "GET",
    "/api/products?sort=price_asc&size=48"
  )
  const rec = await call(null, "GET", "/api/products?sort=recommended&size=48")
  assert.deepEqual(byPrice.body.items, rec.body.items)
})

test("분류 수 — 보이는 · 판매 중 상품만(다온 박스 5 · 봉투 3 · 테이프 4(다온만 보는 tp-0330 · 1.10.0) · 완충재 0)", async () => {
  const r = await call(D, "GET", "/api/categories")
  const n = Object.fromEntries(
    r.body.map((c: { id: string; count: number }) => [c.id, c.count])
  )
  assert.deepEqual([n.box, n.mailer, n.tape, n.cushion], [5, 3, 4, 0])
})

test("세션 — 시험 로그인 쿠키는 리셋에도 남는다 · 계정 id를 손으로 넣은 쿠키는 손님 · 세션 표에는 토큰 해시만", async () => {
  await call(H, "GET", "/api/me")
  await reset()
  const me = await call(H, "GET", "/api/me")
  assert.equal(me.status, 200)
  assert.equal(me.body.grade, "A 등급")
  const forged = await app.request("/api/me", {
    headers: { cookie: `session=${H}` },
  })
  assert.equal(forged.status, 401)
  const guest = await call(null, "GET", "/api/me")
  assert.equal(guest.body.type, "/problems/unauthorized")
  const rows = await sql<
    { token_hash: string }[]
  >`select token_hash from sessions`
  assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash)))
})

test("승인 대기 장바구니 → 403 ACCOUNT_NOT_APPROVED · 손님 → 401", async () => {
  assert.equal(
    (await call(PENDING, "GET", "/api/cart")).body.code,
    "ACCOUNT_NOT_APPROVED"
  )
  assert.equal((await call(null, "GET", "/api/cart")).status, 401)
})
