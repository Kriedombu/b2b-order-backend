// 거래처 가격 조건 판 번호(계약 1.8.0 라-11 · 결정 12-5) — 등급 · 할인율 · 판매 가능 상품 · 상품별 공급가 전체에 판 번호 하나.
// 가격 연산이 바꿀 때마다 판 +1 · 요청의 화면이 본 판(expectedPricingVersion)이 지금과 다르면 409 PRICING_CHANGED + 지금 조건(아무것도 바뀌지 않음) ·
// 동시 요청도 DB가 지킨다(거래처 줄 잠금 — 절대 규칙 6)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { adminCaller, useShop } from "./shop-helpers.ts"

const { app, reset, sql } = await useShop()
const admin = adminCaller(app)
beforeEach(reset)

const URL_ = "/accounts/acc-hanbit/pricing"
const version = async () =>
  (await admin("/accounts/acc-hanbit")).body.pricingVersion as number
const rateNow = async () =>
  Number(
    (
      await sql<
        { r: string }[]
      >`select discount_rate::text as r from accounts where id = 'acc-hanbit'`
    )[0]!.r
  )
const auditCount = async () =>
  (await admin("/audit?action=account.pricing&size=1")).body.total as number

test("두 창 — 먼저 저장 200 · 판 +1 → 옛 판으로 저장 409 PRICING_CHANGED + 지금 조건 · 아무것도 바뀌지 않음", async () => {
  const v = await version()
  assert.equal(v, 1)
  const a = await admin(
    URL_,
    { expectedPricingVersion: v, discountRate: 0.06 },
    "k-1"
  )
  assert.deepEqual([a.status, a.body.pricingVersion], [200, v + 1])
  const b = await admin(
    URL_,
    { expectedPricingVersion: v, discountRate: 0.08 },
    "k-2"
  )
  assert.deepEqual([b.status, b.body.code], [409, "PRICING_CHANGED"])
  assert.deepEqual(
    [b.body.current.pricingVersion, b.body.current.discountRate],
    [v + 1, 0.06]
  )
  assert.equal(typeof b.body.current.grade, "string")
  assert.ok(b.body.current.gradeName)
  assert.match(b.body.detail, /할인율 6%/)
  assert.equal(await rateNow(), 0.06)
  // 판매 상품 · 공급가만 바꿔도 판이 오른다(등급 · 할인율만이 아니다 — 12-5)
  const c = await admin(
    URL_,
    {
      expectedPricingVersion: v + 1,
      contractPrices: [{ productId: "bx-0101", packPrice: 21000 }],
    },
    "k-3"
  )
  assert.deepEqual([c.status, c.body.pricingVersion], [200, v + 2])
  const d = await admin(
    URL_,
    { expectedPricingVersion: v + 1, grade: "B" },
    "k-4"
  )
  assert.equal(d.body.code, "PRICING_CHANGED")
})

test("판 번호 없음 · 꼴 틀림 400 · 같은 값이면 판 그대로 · 감사 기록 없음 · 없는 거래처 404가 409보다 먼저 · 409가 422보다 먼저", async () => {
  assert.equal((await admin(URL_, { discountRate: 0.06 }, "k-a")).status, 400)
  assert.equal(
    (
      await admin(
        URL_,
        { expectedPricingVersion: "1", discountRate: 0.06 },
        "k-b"
      )
    ).status,
    400
  )
  const v = await version()
  const before = await auditCount()
  const rate = await rateNow()
  const same = await admin(
    URL_,
    { expectedPricingVersion: v, discountRate: rate },
    "k-c"
  )
  assert.deepEqual([same.status, same.body.pricingVersion], [200, v])
  assert.equal(await auditCount(), before)
  assert.equal(
    (
      await admin(
        "/accounts/acc-nope/pricing",
        { expectedPricingVersion: 99, discountRate: 0.1 },
        "k-d"
      )
    ).status,
    404
  )
  const stale = await admin(
    URL_,
    { expectedPricingVersion: v + 5, discountRate: 2 },
    "k-e"
  )
  assert.deepEqual([stale.status, stale.body.code], [409, "PRICING_CHANGED"])
})

test("동시 — 같은 판을 본 두 저장이 함께 와도 하나만 200 · 다른 쪽 409(거래처 줄 잠금)", async () => {
  const v = await version()
  const [x, y] = await Promise.all([
    admin(URL_, { expectedPricingVersion: v, discountRate: 0.03 }, "k-x"),
    admin(URL_, { expectedPricingVersion: v, discountRate: 0.04 }, "k-y"),
  ])
  assert.deepEqual([x.status, y.status].sort(), [200, 409])
  assert.equal(await version(), v + 1)
  const won = x.status === 200 ? 0.03 : 0.04
  assert.equal(await rateNow(), won)
})
