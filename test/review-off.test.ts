// 일반 실행(REVIEW_MODE 꺼짐)에서 시험 약속은 없는 주소처럼 404 — 계약 머리 설명 · W4b 검증 ⑤. 시험 시계도 읽지 않는다(실제 시각)
// 시험 약속 목록은 계약에서 읽는다(x-test-only — 사용자 웹 · 어드민 모두) · 계약 밖 검토 도구(쪽 크기) · 견본 관리자 · 검토 상태 머리글까지(W6 — 전에는 손으로 적은 여섯 줄이었다)
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { seedAdmin } from "../src/admin/seed.ts"
import { hashPassword } from "../src/password.ts"
import { seed } from "../src/seed.ts"
import { openSession } from "../src/session.ts"
import { startExpireJob } from "../src/shop/jobs.ts"
import { useTestDb } from "./helpers.ts"

process.env.REVIEW_MODE = "0"
const { app, sql } = await useTestDb()
await seed(sql, Date.now())
await sql.begin((tx) => seedAdmin(tx))

/** 계약의 시험 약속 — [메서드, /api 경로]. 경로 변수는 아무 값(x) */
function testOnlyOps(): [string, string][] {
  const ops: [string, string][] = []
  let at: string | null = null
  let method: string | null = null
  for (const line of readFileSync("contract/openapi.yaml", "utf8").split(
    "\n"
  )) {
    const p = /^ {2}(\/\S*):/.exec(line)
    if (p) at = p[1]!
    const m = /^ {4}(get|post|put|patch|delete):/.exec(line)
    if (m) method = m[1]!.toUpperCase()
    if (at && method && /^\s+x-test-only: true\s*$/.test(line))
      ops.push([method, "/api" + at.replace(/\{[^}]+\}/g, "x")])
  }
  return ops
}
const REVIEW: [string, string][] = [
  ...testOnlyOps(),
  // 계약 밖 검토 도구(판정 #4)
  ["POST", "/api/review/page-size"],
]

test("시험 약속 — 계약의 x-test-only 전부(사용자 웹 · 어드민) · 검토 도구가 일반 실행에서 404 · 본문 없음 · 쿠키 없음", async () => {
  assert.ok(
    REVIEW.length >= 15,
    `시험 약속을 계약에서 ${REVIEW.length - 1}개만 찾았다`
  )
  assert.ok(REVIEW.some(([, p]) => p.startsWith("/api/admin/review/")))
  const user = `session=${await openSession(sql, "acc-hanbit")}`
  for (const [method, path] of REVIEW)
    for (const cookie of [null, user]) {
      const res = await app.request(path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
        },
        body:
          method === "GET"
            ? undefined
            : JSON.stringify({ userId: "acc-hanbit" }),
      })
      assert.equal(res.status, 404, `${method} ${path}`)
      assert.equal(await res.text(), "", `${method} ${path}`)
      assert.equal(res.headers.get("set-cookie"), null, `${method} ${path}`)
    }
})

test("견본 관리자(알려진 비밀번호)는 일반 실행에서 401 · 검토 상태 머리글(x-review-state)은 읽지 않는다", async () => {
  for (const [email, password] of [
    ["admin@example.com", "admin1234"],
    ["operator@example.com", "operator1234"],
  ]) {
    const res = await app.request("/api/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    })
    assert.equal(res.status, 401, email)
  }
  // 견본이 아닌 관리자(운영에서 사람이 정한 비밀번호)는 들어온다
  await sql`insert into admins (id, name, email, role, status, created_at, password_hash, sample)
    values ('w6-real', '실제 관리자', 'real@example.com', 'super_admin', 'active', now(), ${await hashPassword("real-pass-1234")}, false)`
  const login = await app.request("/api/admin/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "real@example.com",
      password: "real-pass-1234",
    }),
  })
  assert.equal(login.status, 204)
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!
  for (const [path, state] of [
    ["/api/admin/signups", "error"],
    ["/api/admin/orders", "empty"],
    ["/api/admin/staff", "error"],
    ["/api/admin/products", "many"],
    ["/api/admin/audit", "long"],
  ] as const) {
    const plain = await app.request(path, { headers: { cookie } })
    const withState = await app.request(path, {
      headers: { cookie, "x-review-state": state },
    })
    assert.equal(plain.status, 200, path)
    assert.equal(withState.status, 200, `${path} ${state}`)
    assert.equal(await withState.text(), await plain.text(), `${path} ${state}`)
  }
  // 결제 대행사 흉내(pg_fail · pg_down — 1.3.0)도 읽지 않는다: 카드 반품 환불이 그대로 된다(결제 키 없는 견본 결제 — PG를 부르지 않음)
  const move = (to: string, state?: string) =>
    app.request("/api/admin/orders/or-11/status", {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        ...(state ? { "x-review-state": state } : {}),
      },
      body: JSON.stringify({ to }),
    })
  assert.equal((await move("returned", "pg_down")).status, 200)
  assert.equal((await move("refunded", "pg_fail")).status, 200)
  // 초대 수락은 계약 연산이라 일반 실행에도 있다(로그인 전) — 본문이 없으면 400(404가 아님)
  const accept = await app.request("/api/admin/invites/accept", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  assert.equal(accept.status, 400)
})

test("계정 id를 손으로 넣은 쿠키는 손님(401)", async () => {
  const res = await app.request("/api/me", {
    headers: { cookie: "session=acc-hanbit" },
  })
  assert.equal(res.status, 401)
})

test("일반 실행의 입금 기한 작업 — 시작하자마자 한 번 돌고(기한 지난 or-02 자동 취소) 멈추면 더 돌지 않는다", async () => {
  const stopJob = startExpireJob(sql, 60_000)
  await stopJob()
  const [o] = await sql<
    { status: string }[]
  >`select status from orders where id = 'or-02'`
  assert.equal(o?.status, "auto_canceled")
})

test("일반 실행 — 카드 확인에 결제 키 없이 success면 400(시험 결제는 검토 모드에서만)", async () => {
  const token = await openSession(sql, "acc-hanbit")
  const res = await app.request("/api/orders/or-03/payments/confirm", {
    method: "POST",
    headers: { cookie: `session=${token}`, "content-type": "application/json" },
    body: JSON.stringify({ result: "success", amount: 1 }),
  })
  const total = (
    await sql<{ total: number }[]>`select total from orders where id = 'or-03'`
  )[0]!.total
  const right = await app.request("/api/orders/or-03/payments/confirm", {
    method: "POST",
    headers: { cookie: `session=${token}`, "content-type": "application/json" },
    body: JSON.stringify({ result: "success", amount: total }),
  })
  assert.equal(res.status, 409) // 금액 다름이 먼저(목과 같은 순서)
  assert.equal(right.status, 400)
  assert.equal(((await right.json()) as { code: string }).code, "BAD_REQUEST")
})

test("일반 실행 — 결제 대행사 흉내(testSetPg 칸)는 읽지 않는다: 켜져 있어도 카드 입금 대기 바로 취소가 그대로 된다(1.9.0)", async () => {
  await sql`update review_clock set pg_down = true where id = 1`
  try {
    const token = await openSession(sql, "acc-hanbit")
    const [o] = await sql<{ id: string }[]>`
      select id from orders where account_id = 'acc-hanbit' and status = 'awaiting_payment' and pay_method = 'card' order by id limit 1`
    assert.ok(o, "시드에 한빛 카드 입금 대기 주문이 있다")
    const res = await app.request(`/api/orders/${o.id}/cancel`, {
      method: "POST",
      headers: { cookie: `session=${token}` },
    })
    assert.equal(res.status, 200)
  } finally {
    await sql`update review_clock set pg_down = false where id = 1`
  }
})
