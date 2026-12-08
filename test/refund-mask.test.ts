// 환불 계좌 가림(계약 1.8.0 B09 · 결정 R05) — 거래처 응답은 늘 가림 · 관리자는 결제가 환불 대기일 때만 전체 · 환불을 마치면 저장한 값도 가림
// 가림 꼴: 끝 4자리만 숫자 · 앞 숫자는 * · 하이픈 자리 그대로(111-222222-33333 → ***-******-*3333)
import assert from "node:assert/strict"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { beforeEach, test } from "node:test"
import { pathToFileURL } from "node:url"

import { migrate } from "../db/migrate.ts"
import { maskAccountNumber } from "../src/shop/rules.ts"
import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, reset, sql } = await useShop()
const admin = adminCaller(app)
beforeEach(reset)

const FULL = "111-222222-33333"
const MASKED = "***-******-*3333"
const stored = async (id: string) =>
  (
    await sql<
      { n: string | null }[]
    >`select claim_refund_account->>'number' as n from orders where id = ${id}`
  )[0]!.n

test("가림 꼴 — 끝 4자리만 숫자 · 하이픈 자리 그대로 · 이미 가린 값은 그대로", () => {
  assert.equal(maskAccountNumber(FULL), MASKED)
  assert.equal(maskAccountNumber("1234567890"), "******7890")
  assert.equal(maskAccountNumber(MASKED), MASKED)
})

test("거래처 응답 — 요청 중(or-10) · 환불 대기(or-12) 모두 가림(masked true · 은행 · 예금주 그대로)", async () => {
  for (const id of ["or-10", "or-12"]) {
    const r = await call(H, "GET", `/api/orders/${id}`)
    assert.deepEqual(r.body.claim.refundAccount, {
      bank: "견본은행",
      number: MASKED,
      holder: "한빛물산",
      masked: true,
    })
  }
})

test("관리자 응답 — 요청 중(결제 완료) 가림 · 환불 대기 전체 · 환불 완료 뒤 가림이고 저장한 값에도 전체 번호가 없다", async () => {
  const c = (await admin("/orders/or-10")).body
  assert.deepEqual(
    [c.claim.refundAccount.masked, c.claim.refundAccount.number],
    [true, MASKED]
  )
  const r = (await admin("/orders/or-12")).body
  assert.deepEqual(
    [r.claim.refundAccount.masked, r.claim.refundAccount.number],
    [false, FULL]
  )
  const done = await admin(
    "/orders/or-12/status",
    { to: "refunded", from: "returned" },
    "k-mask"
  )
  assert.equal(done.status, 200)
  assert.deepEqual(
    [
      done.body.claim.refundAccount.masked,
      done.body.claim.refundAccount.number,
    ],
    [true, MASKED]
  )
  assert.equal(await stored("or-12"), MASKED)
})

test("마이그레이션 — 이미 환불을 마친 줄의 저장 값을 한 번 가린다(환불 대기 · 요청 중은 그대로)", async () => {
  await sql`update orders set pay_status = 'refunded' where id = 'or-12'`
  const dir = await mkdtemp(path.join(tmpdir(), "mask-mig-"))
  const name = "9911_refund_mask_again.sql"
  try {
    await copyFile(
      new URL("../db/migrations/0011_refund_mask.sql", import.meta.url),
      path.join(dir, name)
    )
    assert.deepEqual(await migrate(sql, pathToFileURL(dir + path.sep)), [name])
    assert.equal(await stored("or-12"), MASKED)
    assert.equal(await stored("or-10"), FULL)
  } finally {
    await sql`delete from schema_migrations where name = ${name}`
    await rm(dir, { recursive: true, force: true })
  }
})
