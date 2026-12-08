// 탈퇴(검수 7-2 · A22) — 화면의 약속(「장바구니 · 견적함은 지워집니다」 — 사용자 웹 U26)대로 지운다 · 주문 기록은 남는다(W6)
import assert from "node:assert/strict"
import { test } from "node:test"

import { D, useShop } from "./shop-helpers.ts"

const { call, reset, sql } = await useShop()
await reset()

const count = async (table: "cart_lines" | "quote_basket_lines") =>
  (
    await sql<
      { n: number }[]
    >`select count(*)::int as n from ${sql(table)} where account_id = ${D}`
  )[0]!.n

test("탈퇴하면 장바구니 · 견적함 줄을 지운다 · 주문은 남는다 · 같은 이메일로 로그인 — 비밀번호가 맞으면 403 ACCOUNT_WITHDRAWN(1.10.0 · 정책 ⑫)", async () => {
  const list = await call(D, "GET", "/api/products?size=1")
  const p = list.body.items[0] as { id: string; moq: number }
  assert.equal(
    (
      await call(D, "POST", "/api/cart/lines", {
        lines: [{ productId: p.id, quantity: p.moq }],
      })
    ).status,
    200
  )
  await sql`insert into quote_basket_lines (account_id, product_id, quantity) values (${D}, ${p.id}, ${p.moq})`
  assert.equal(await count("cart_lines"), 1)
  assert.equal(await count("quote_basket_lines"), 1)
  const orders = (
    await sql<
      { n: number }[]
    >`select count(*)::int as n from orders where account_id = ${D}`
  )[0]!.n
  const r = await call(D, "POST", "/api/me/withdraw", { password: "test1234" })
  assert.equal(r.status, 204)
  assert.equal(await count("cart_lines"), 0)
  assert.equal(await count("quote_basket_lines"), 0)
  assert.equal(
    (
      await sql<
        { n: number }[]
      >`select count(*)::int as n from orders where account_id = ${D}`
    )[0]!.n,
    orders
  )
  const login = await call(null, "POST", "/api/auth/login", {
    email: "dawon@example.com",
    password: "test1234",
  })
  assert.equal(login.status, 403)
  assert.equal(login.body.code, "ACCOUNT_WITHDRAWN")
})
