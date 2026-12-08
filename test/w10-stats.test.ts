// 계약 1.10.0 통계 · 목록(변경안 6절) — 통계 기간(13-①) · 내려받기(13-②) · 주문 목록 거래처 거르기(13-③) · 감사 대상 찾기 · 내려받기(R29)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()
beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})
const admin = adminCaller(app)
const operator = adminCaller(app, "operator@example.com")
const kst = (ms: number) =>
  new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10)
const today = kst(Date.now())
const daysAgo = (n: number) => kst(Date.now() - n * 86_400_000)

test("통계 기간(13-①) — from · to를 주면 그 창 · 일 단위 칸 수 = 날 수 · 하나만 주면 400 · 거꾸로 400 · 오늘 뒤 400 · 93일 400", async () => {
  const r = await admin(`/stats?unit=day&from=${daysAgo(29)}&to=${today}`)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.from, daysAgo(29))
  assert.equal(r.body.to, today)
  assert.equal(r.body.series.length, 30)
  assert.equal((await admin(`/stats?unit=day&from=${today}`)).status, 400)
  assert.equal(
    (await admin(`/stats?unit=day&from=${today}&to=${daysAgo(1)}`)).status,
    400
  )
  assert.equal(
    (
      await admin(
        `/stats?unit=day&from=${today}&to=${kst(Date.now() + 86_400_000)}`
      )
    ).status,
    400
  )
  assert.equal(
    (await admin(`/stats?unit=day&from=${daysAgo(92)}&to=${today}`)).status,
    400
  )
  const m = await admin(`/stats?unit=month&from=${daysAgo(400)}&to=${today}`)
  assert.equal(m.status, 200, m.text)
  assert.equal(m.body.series[0].start, daysAgo(400))
})

test("통계 내려받기(13-②) — 운영자도 · CSV에 구간 머리 줄과 거래처 표 · 감사 excel.stats", async () => {
  const r = await operator(`/stats/export?unit=week`)
  assert.equal(r.status, 200, r.text)
  assert.match(r.text, /구간 시작,구간 끝,결제,환불,순매출,주문 수/)
  assert.match(r.text, /거래처,주문 수,결제,순매출/)
  const [last] = await sql<
    { action: string }[]
  >`select action from audit_log order by n desc limit 1`
  assert.equal(last!.action, "excel.stats")
})

test("주문 목록 거래처 거르기(13-③) — accountId를 주면 그 거래처 주문만", async () => {
  const all = (await admin("/orders?size=100")).body.items as {
    accountId: string
  }[]
  assert.ok(all.some((o) => o.accountId !== H))
  const mine = (await admin(`/orders?accountId=${H}&size=100`)).body.items as {
    accountId: string
  }[]
  assert.ok(mine.length > 0)
  assert.ok(mine.every((o) => o.accountId === H))
})

test("감사 대상 찾기 · 내려받기(R29) — target 「종류:id」 · 꼴이 틀리면 400 · 운영자 내려받기 403 · 틀린 비밀번호 422 · 맞으면 CSV · 감사 excel.audit", async () => {
  await admin(`/accounts/${H}`) // 상세 열람 → 감사 줄(대상 account:acc-hanbit)
  const byTarget = await admin(`/audit?target=account:${H}`)
  assert.equal(byTarget.status, 200, byTarget.text)
  const items = byTarget.body.items as {
    target: { type: string; id: string } | null
  }[]
  assert.ok(items.length > 0)
  assert.ok(
    items.every((x) => x.target?.type === "account" && x.target.id === H)
  )
  assert.equal((await admin("/audit?target=틀림")).status, 400)
  assert.equal(
    (await operator("/audit/export", { password: "operator1234" })).status,
    403
  )
  assert.equal((await admin("/audit/export", { password: "틀림" })).status, 422)
  const ok = await admin("/audit/export", {
    password: "admin1234",
    target: `account:${H}`,
  })
  assert.equal(ok.status, 200, ok.text)
  assert.match(ok.text, /^시각,관리자,관리자 이메일,행동/)
  const [last] = await sql<
    { action: string; summary: string }[]
  >`select action, summary from audit_log order by n desc limit 1`
  assert.equal(last!.action, "excel.audit")
  assert.match(last!.summary, /target=account:/)
})
