// 계약 1.11.0 자 — 판매 상품 변경 미리 보기 수(PricingImpact.offeredCount · 물음 2)
// 화면이 「전체 상품 수 − 뺀 수」로 세면 공개 대상 「고른 거래처만」 상품(시드 tp-0330 — 다원만)이 한빛에게도 세어졌다 — 서버가 offered()로 센다
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

test("전체 판매로 바꾸면 — 다른 거래처 전용 상품은 세지 않음", async () => {
  const [all] = await sql<
    { n: number }[]
  >`select count(*)::int as n from products`
  const [only] = await sql<{ n: number }[]>`
    select count(*)::int as n from products p where audience = 'selected'
      and not exists (select 1 from product_audience x where x.product_id = p.id and x.account_id = ${H})`
  assert.ok(only!.n >= 1, "시드에 다른 거래처 전용 상품이 없다")
  const r = await admin(`/accounts/${H}/pricing/impact?mode=all`)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.offeredCount, all!.n - only!.n)
})

test("지금 조건 그대로 — 거래처 목록의 판매 가능 수와 같음", async () => {
  const list = (await admin("/accounts?size=100")).body.items as {
    id: string
    offeredCount: number
  }[]
  const now = list.find((a) => a.id === H)!.offeredCount
  const r = await admin(`/accounts/${H}/pricing/impact?mode=all&except=gl-0810`)
  assert.equal(r.body.offeredCount, now)
})
