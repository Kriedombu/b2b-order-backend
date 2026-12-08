// 계약 1.10.0 상품 공개 대상(변경안 5절 · 요청서 2 · 결정 ③ ④) · 판매 중지로 등록(마-03) · 가격 조건 영향 수(정책 ⑰ · 마-21 · 라-14)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { D, H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)

async function create(sku: string, extra: Record<string, unknown>) {
  const cats = (await admin("/categories")).body as { id: string }[]
  return admin(
    "/products",
    {
      sku,
      name: `공개 시험 ${sku}`,
      categoryId: cats[0]!.id,
      spec: "규격",
      pack: { per: 10, unit: "개" },
      moq: 1,
      step: 1,
      listPrice: 10000,
      stockQty: 100,
      lowStock: 10,
      isNew: false,
      isPick: false,
      returnable: true,
      ...extra,
    },
    `pc-${sku}`
  )
}

test("고른 거래처만(요청서 2 · 결정 ④) — 고른 거래처는 보고 · 다른 거래처 · 손님은 못 봄(404) · 관리자 상세에 공개 대상 거래처", async () => {
  const r = await create("AU-0001", {
    audience: "selected",
    audienceAccountIds: [H],
  })
  assert.equal(r.status, 201, r.text)
  assert.equal(r.body.audience, "selected")
  assert.deepEqual(
    (r.body.audienceAccounts as { id: string }[]).map((x) => x.id),
    [H]
  )
  assert.equal((await call(H, "GET", "/api/products/au-0001")).status, 200)
  assert.equal((await call(D, "GET", "/api/products/au-0001")).status, 404)
  assert.equal((await call(null, "GET", "/api/products/au-0001")).status, 404)
  const list = (await call(null, "GET", "/api/products?q=AU-0001")).body
    .items as unknown[]
  assert.equal(list.length, 0)
})

test("공개 대상 판정 — 고른 거래처 0곳 · 없는 거래처는 422 · 고쳐서 「모두」면 손님도 봄 · 기본은 모두(결정 ③)", async () => {
  assert.equal(
    (await create("AU-0002", { audience: "selected", audienceAccountIds: [] }))
      .status,
    422
  )
  assert.equal(
    (
      await create("AU-0003", {
        audience: "selected",
        audienceAccountIds: ["acc-없음"],
      })
    ).status,
    422
  )
  const plain = await create("AU-0004", {})
  assert.equal(plain.status, 201, plain.text)
  assert.equal(plain.body.audience, "all")
  const sel = await create("AU-0005", {
    audience: "selected",
    audienceAccountIds: [H],
  })
  assert.equal(sel.status, 201)
  const all = await admin(
    "/products/au-0005",
    { audience: "all" },
    undefined,
    undefined,
    "PATCH"
  )
  assert.equal(all.status, 200, all.text)
  assert.equal((await call(null, "GET", "/api/products/au-0005")).status, 200)
})

test("판매 중지로 등록(마-03)", async () => {
  const r = await create("AU-0006", { discontinued: true })
  assert.equal(r.status, 201, r.text)
  assert.equal(r.body.discontinued, true)
})

test("가격 조건 영향 수(⑰) — 고른 분류 없이 바꾸면 장바구니 줄이 모두 걸림 · 지금 판매 제한 수 · 방식이 틀리면 400 · 없는 거래처 404", async () => {
  const cart = (await call(H, "GET", "/api/cart")).body.lines as unknown[]
  const detail = await admin(`/accounts/${H}`)
  const r = await admin(`/accounts/${H}/pricing/impact?mode=categories`)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.cartLines, cart.length)
  assert.equal(r.body.restrictionsDropped, detail.body.offer.except.length)
  assert.equal(
    (await admin(`/accounts/${H}/pricing/impact?mode=x`)).status,
    400
  )
  assert.equal(
    (await admin("/accounts/acc-없음/pricing/impact?mode=all")).status,
    404
  )
})
