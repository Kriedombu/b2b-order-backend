// 데모 모드(DEMO_MODE=1 · 계약 1.14.0) — 체험 계정 막기 403 DEMO_LOCKED(다섯 연산 · 차례) · 체험 계정 하나만 로그인 · 메일 끔 · 정각 되돌림(/jobs/demo-reset)
// 일반 실행(검토 모드 꺼짐) · 표면 비밀 없음(로컬) · 작업 비밀 · 메일 주소가 있어도 보내지 않는지 본다. 설정은 앱을 불러오기 전에
import assert from "node:assert/strict"
import { randomBytes, randomInt } from "node:crypto"
import { before, test } from "node:test"

import { memoryStore, objectName, setStore } from "../src/storage.ts"
import { useTestDb } from "./helpers.ts"

const JOB = randomBytes(30).toString("base64url")
/** 체험 계정 비밀번호 — 실행마다 무작위(글자 + 숫자 · 8자 이상) */
const PASSWORD = `demo${randomInt(10_000_000, 99_999_999)}`
const MAIL_URL = "https://mail.invalid/exec"
Object.assign(process.env, {
  REVIEW_MODE: "0",
  DEMO_MODE: "1",
  DEMO_PASSWORD: PASSWORD,
  JOB_SECRET: JOB,
  MAIL_URL,
  MAIL_SECRET: randomBytes(30).toString("base64url"),
  INTERNAL_SECRET: "",
  INTERNAL_SECRET_WEB: "",
  INTERNAL_SECRET_ADMIN: "",
})
// 메일 웹 앱으로 나가는 요청을 센다(데모는 0이어야 한다)
const realFetch = globalThis.fetch
let mailCalls = 0
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input instanceof Request ? input.url : input).startsWith(MAIL_URL))
    mailCalls += 1
  return realFetch(input, init)
}) as typeof fetch

const { app, sql } = await useTestDb()
const store = memoryStore()
setStore(store)

const DEALER_EMAIL = "hanbit@example.com"

const reset = async () => {
  const r = await app.request("/jobs/demo-reset", {
    method: "POST",
    headers: { "x-internal-secret": JOB },
  })
  assert.equal(r.status, 200)
  return (await r.json()) as {
    removed?: number
    failed?: number
    ms?: number
    skipped?: true
  }
}
before(reset)

const cookieOf = (r: Response) =>
  (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
const json = (body: unknown) => ({
  "content-type": "application/json",
  body: JSON.stringify(body),
})

async function dealerLogin(email = DEALER_EMAIL, password = PASSWORD) {
  const r = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  })
  return { status: r.status, cookie: cookieOf(r) }
}
async function adminLogin(email: string, password = PASSWORD) {
  const r = await app.request("/api/admin/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  })
  return { status: r.status, cookie: cookieOf(r) }
}
async function call(
  path: string,
  method: string,
  cookie: string | null,
  body?: unknown
) {
  const { "content-type": type, body: text } = json(body ?? {})
  const r = await app.request(path, {
    method,
    headers: {
      "content-type": type,
      ...(cookie ? { cookie } : {}),
    },
    body: method === "GET" ? undefined : text,
  })
  const raw = await r.text()
  return {
    status: r.status,
    type: r.headers.get("content-type") ?? "",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다
    body: (raw ? JSON.parse(raw) : null) as any,
  }
}
const isDemoLocked = (r: Awaited<ReturnType<typeof call>>) =>
  r.status === 403 &&
  r.type.startsWith("application/problem+json") &&
  r.body.code === "DEMO_LOCKED" &&
  r.body.type === "/problems/demo-locked"

test("로그인 — 체험 거래처 · 체험 관리자는 DEMO_PASSWORD로 된다 · 견본 비밀번호(test1234 · admin1234)와 다른 견본 계정은 안 된다", async () => {
  assert.equal((await dealerLogin()).status, 200)
  assert.notEqual((await dealerLogin(DEALER_EMAIL, "test1234")).status, 200)
  assert.notEqual(
    (await dealerLogin("dawon@example.com", "test1234")).status,
    200
  )
  assert.notEqual((await dealerLogin("dawon@example.com")).status, 200)
  assert.equal((await adminLogin("admin@example.com")).status, 204)
  assert.equal((await adminLogin("admin@example.com", "admin1234")).status, 401)
  assert.equal(
    (await adminLogin("operator@example.com", "operator1234")).status,
    401
  )
  assert.equal((await adminLogin("operator@example.com")).status, 401)
})

test("거래처 DEMO_LOCKED — 체험 거래처의 비밀번호 바꾸기 · 탈퇴(빈 본문이어도 400보다 먼저) · 손님은 401 · 다른 거래처는 막지 않는다", async () => {
  const { cookie } = await dealerLogin()
  assert.ok(isDemoLocked(await call("/api/me/password", "POST", cookie)))
  assert.ok(isDemoLocked(await call("/api/me/withdraw", "POST", cookie)))
  const locked = await call("/api/me/password", "POST", cookie)
  assert.equal(locked.body.title, "데모에서는 이 기능을 이용할 수 없습니다")
  // 손님 — 401이 먼저
  assert.equal((await call("/api/me/password", "POST", null)).status, 401)
  assert.equal((await call("/api/me/withdraw", "POST", null)).status, 401)
  // 다른 거래처(견본은 잠겨 있어 세션을 바로 연다) — 막지 않고 연산이 판정한다
  const { openSession } = await import("../src/session.ts")
  const other = `session=${await openSession(sql, "acc-dawon")}`
  // 빈 본문 — 연산의 판정(다시 확인 403 REAUTH_REQUIRED · 400)이지 DEMO_LOCKED가 아니다
  const pw = await call("/api/me/password", "POST", other)
  assert.ok(pw.status === 400 || pw.status === 403, `${pw.status}`)
  assert.notEqual(pw.body.code, "DEMO_LOCKED")
  // 체험 거래처는 그대로 — 탈퇴되지 않았다
  const [acc] = await sql<{ status: string }[]>`
    select status from accounts where id = 'acc-hanbit'`
  assert.equal(acc!.status, "approved")
})

test("어드민 DEMO_LOCKED — 체험 관리자의 비밀번호 바꾸기 · 체험 관리자 대상 관리자 고치기 · 체험 거래처 대상 정지(빈 본문이어도) · 다른 대상은 막지 않는다 · 손님 401", async () => {
  const { cookie } = await adminLogin("admin@example.com")
  const own = await call("/api/admin/me/password", "POST", cookie)
  assert.ok(isDemoLocked(own))
  // 문구는 거래처와 같은 공통 코드 문구(사본 src/messages.ts — 백엔드에 따로 두지 않는다)
  const shop = await call(
    "/api/me/password",
    "POST",
    (await dealerLogin()).cookie
  )
  assert.deepEqual(
    [own.body.title, own.body.detail],
    [shop.body.title, shop.body.detail]
  )
  assert.ok(
    isDemoLocked(await call("/api/admin/staff/U-1001", "PATCH", cookie))
  )
  assert.ok(
    isDemoLocked(
      await call("/api/admin/accounts/acc-hanbit/suspend", "POST", cookie)
    )
  )
  // 다른 대상 — 연산이 판정한다(DEMO_LOCKED 아님)
  const staff = await call("/api/admin/staff/U-1002", "PATCH", cookie)
  assert.notEqual(staff.body?.code, "DEMO_LOCKED", `${staff.status}`)
  const susp = await call(
    "/api/admin/accounts/acc-dawon/suspend",
    "POST",
    cookie
  )
  assert.notEqual(susp.body?.code, "DEMO_LOCKED")
  assert.ok(susp.status >= 400 && susp.status < 500)
  // 손님 — 401이 먼저
  for (const [path, method] of [
    ["/api/admin/me/password", "POST"],
    ["/api/admin/staff/U-1001", "PATCH"],
    ["/api/admin/accounts/acc-hanbit/suspend", "POST"],
  ] as const)
    assert.equal((await call(path, method, null)).status, 401)
  const [a] = await sql<{ status: string }[]>`
    select status from accounts where id = 'acc-hanbit'`
  assert.equal(a!.status, "approved")
})

test("메일 — 데모는 MAIL_URL이 있어도 밖으로 보내지 않는다(쌓기만)", async () => {
  const before = mailCalls
  const r = await app.request("/api/password-reset/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: DEALER_EMAIL }),
  })
  assert.ok(r.status < 300, `재설정 요청 ${r.status}`)
  const { mailIdle } = await import("../src/shop/mail.ts")
  await mailIdle()
  await new Promise((resolve) => setTimeout(resolve, 50))
  const [q] = await sql<{ n: number }[]>`
    select count(*)::int as n from mail_outbox where to_addr = ${DEALER_EMAIL}`
  assert.ok(q!.n >= 1, "발송 큐에는 쌓인다")
  assert.equal(mailCalls, before, "메일 웹 앱을 부르지 않는다")
})

test("되돌림 — 지난 거래처 · 관리자 쿠키는 401(세션 두 표를 지움) · 체험 계정은 다시 로그인 · 바꾼 비밀번호 · 잠금도 되돌림 · 견본이 아닌 사진 파일을 지움", async () => {
  const dealer = await dealerLogin()
  const admin = await adminLogin("admin@example.com")
  assert.equal(
    (await call("/api/me/summary", "GET", dealer.cookie)).status,
    200
  )
  assert.equal((await call("/api/admin/me", "GET", admin.cookie)).status, 200)
  // 방문자가 남긴 것 — 체험 계정 비밀번호 · 상태가 바뀌고 로그인 실패가 쌓였다 · 견본이 아닌 사진(삭제 큐 · 저장소)
  await sql`update accounts set password_hash = 'x' where id = 'acc-hanbit'`
  await sql`update admins set password_hash = 'x', status = 'disabled' where email = 'admin@example.com'`
  const stray = "i_" + "q".repeat(26)
  await store.put(stray, {
    small: new Uint8Array([1]),
    large: new Uint8Array([2]),
  })
  await sql`insert into image_delete_queue (key, due_at, reason)
    values (${stray}, now() + interval '8 days', 'detached')`
  const r = await reset()
  assert.equal(r.removed, 1)
  assert.equal(r.failed, 0)
  assert.ok(typeof r.ms === "number")
  // 🔴 지난 쿠키 — 다음 방문자의 계정으로 이어지지 않는다
  assert.equal(
    (await call("/api/me/summary", "GET", dealer.cookie)).status,
    401
  )
  assert.equal((await call("/api/admin/me", "GET", admin.cookie)).status, 401)
  const [s] = await sql<{ n: number }[]>`
    select (select count(*) from sessions) + (select count(*) from admin_sessions) as n`
  assert.equal(Number(s!.n), 0)
  assert.equal((await dealerLogin()).status, 200)
  assert.equal((await adminLogin("admin@example.com")).status, 204)
  assert.equal(store.files.has(objectName(stray, "small")), false)
  // 견본 사진은 다시 올라가 있다
  const [p] = await sql<
    { key: string }[]
  >`select key from product_images limit 1`
  assert.ok(store.files.has(objectName(p!.key, "small")))
})

test("되돌림 — 입금 계좌 예금주는 가상 회사 「대런패키징」(관리자가 바꾼 값도 덮는다)", async () => {
  await reset()
  const [s] = await sql<{ holder: string }[]>`
    select deposit_holder as holder from app_settings where id = 1`
  assert.equal(s!.holder, "대런패키징")
})

test("되돌림 — 작업 비밀이 아니면 403(머리글 없음 · 틀린 값) · GET은 없는 주소", async () => {
  for (const secret of [undefined, "x".repeat(40)]) {
    const r = await app.request("/jobs/demo-reset", {
      method: "POST",
      headers: secret ? { "x-internal-secret": secret } : {},
    })
    assert.equal(r.status, 403)
    assert.ok(!(await r.text()).includes(JOB))
  }
  const get = await app.request("/jobs/demo-reset", {
    headers: { "x-internal-secret": JOB },
  })
  assert.equal(get.status, 404)
})

test("되돌림 — 견본이 아닌 사진 파일 지우기가 실패하면 삭제 큐에 남겨 다음 정각에 다시", async () => {
  const stray = "i_" + "r".repeat(26)
  await store.put(stray, {
    small: new Uint8Array([1]),
    large: new Uint8Array([2]),
  })
  await sql`insert into image_delete_queue (key, due_at, reason)
    values (${stray}, now(), 'detached')`
  store.fail.remove = true
  const r = await reset()
  store.fail.remove = false
  assert.equal(r.failed, 1)
  const [q] = await sql<{ n: number }[]>`
    select count(*)::int as n from image_delete_queue where key = ${stray}`
  assert.equal(q!.n, 1)
  const again = await reset()
  assert.equal(again.removed, 1)
  assert.equal(store.files.has(objectName(stray, "small")), false)
})
