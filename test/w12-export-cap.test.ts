// 계약 1.12.0 라 — 내려받기 1만 줄 상한(6차 고침 25): 주문(새로 · 감사 기록과 같은 꼴) · 감사 기록(구현 판단 ③ 2026-11-13 — 계약에 적음)
// 넘으면 422 errors[0].field from · 내려받지 않음 · 감사 기록(excel.orders · excel.audit)을 남기지 않는다. 딱 1만이면 200
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { adminCaller, useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

/** 주문을 total건이 되게 — 시드 주문 한 줄(or-01)을 id · 번호만 바꿔 복제 */
async function ordersUpTo(total: number) {
  const [row] = await sql<
    { n: number }[]
  >`select count(*)::int as n from orders`
  await sql`
    insert into orders
    select (jsonb_populate_record(null::orders,
      to_jsonb(o) || jsonb_build_object('id', 'cap-' || g, 'number', 'CAP-' || g))).*
    from orders o, generate_series(1, ${total - row!.n}) g where o.id = 'or-01'`
}
/** 감사 기록을 total줄이 되게 */
async function auditUpTo(total: number) {
  const [row] = await sql<
    { n: number }[]
  >`select count(*)::int as n from audit_log`
  await sql`
    insert into audit_log (n, at, actor_email, actor_name, action, target_type, target_id, target_label, summary)
    select nextval('audit_seq'), now() - make_interval(secs => g), 'admin@example.com', '시험', 'session.login', null, null, null, '시험 줄'
    from generate_series(1, ${total - row!.n}) g`
}
const countOf = async (action: string) =>
  (
    await sql<
      { n: number }[]
    >`select count(*)::int as n from audit_log where action = ${action}`
  )[0]!.n

test("주문 10,001건 → 422 from(주문 N건 · 1만 건까지 · 기간을 좁혀) · 감사 기록 없음 / 10,000건 → 200", async () => {
  await ordersUpTo(10_001)
  const over = await admin("/excel/orders", { password: "admin1234" })
  assert.equal(over.status, 422, over.text.slice(0, 300))
  assert.equal(over.body.errors[0].field, "from")
  assert.equal(
    over.body.errors[0].message,
    "내려받을 주문이 10,001건입니다 — 한 번에 1만 건까지입니다. 기간을 좁혀 주십시오."
  )
  assert.equal(await countOf("excel.orders"), 0)
  await sql`delete from orders where id = 'cap-1'`
  const fit = await admin("/excel/orders", { password: "admin1234" })
  assert.equal(fit.status, 200, fit.text.slice(0, 300))
  assert.equal(await countOf("excel.orders"), 1)
})

test("감사 기록 10,001줄 → 422 from · 10,000줄 → 200", async () => {
  await auditUpTo(10_001)
  const over = await admin("/audit/export", { password: "admin1234" })
  assert.equal(over.status, 422, over.text.slice(0, 300))
  assert.equal(over.body.errors[0].field, "from")
  assert.match(over.body.errors[0].message, /한 번에 1만 줄까지입니다/)
  // 비밀번호 확인 · 창 열기가 감사에 한 줄을 더할 수 있다 — 지금 수에서 1만으로 맞춘다
  const [row] = await sql<
    { n: number }[]
  >`select count(*)::int as n from audit_log`
  await sql`delete from audit_log where n in (
    select n from audit_log where summary = '시험 줄' order by n limit ${row!.n - 10_000})`
  const fit = await admin("/audit/export", {})
  assert.equal(fit.status, 200, fit.text.slice(0, 300))
})
