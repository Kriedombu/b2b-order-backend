// 관리자 초대 수락(H-2 · 계약 1.3.0) — 불변식마다 정상 하나 + 거절 하나. 토큰은 초대 메일 본문에만(시험 약속 GET /api/admin/review/mails로 읽는다)
// 한 번만 · 계정마다 살아 있는 링크 하나는 DB가 지킨다(링크 줄 잠금 · 부분 고유 색인 — db/migrations/0007)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
beforeEach(async () => {
  const res = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(res.status, 204)
})

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
async function req(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    headers: res.headers,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다(모양은 어드민 판정 표가 잰다)
    body: (text ? parse(text) : null) as any,
  }
}
async function superCookie() {
  const r = await req("POST", "/api/admin/review/login", {
    email: "admin@example.com",
  })
  assert.equal(r.status, 204)
  return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}
async function invite(cookie: string, email: string, key: string) {
  const r = await req(
    "POST",
    "/api/admin/staff",
    { name: "초대 시험", email, role: "operator" },
    { cookie, "Idempotency-Key": key }
  )
  assert.equal(r.status, 201)
  return r.body.id as string
}
async function tokenFor(email: string): Promise<string> {
  const mails = (await req("GET", "/api/admin/review/mails")).body as {
    to: string
    body: string
  }[]
  const m = mails.find((x) => x.to === email)
  const t = m?.body.match(/\/invite#token=([\w-]+)/)?.[1]
  assert.ok(t, `${email} 초대 메일의 링크`)
  return t
}
const accept = (token: string, password: string) =>
  req("POST", "/api/admin/invites/accept", { token, password })
const statusOf = async (id: string) =>
  (
    await sql<
      { status: string; sample: boolean; has: boolean }[]
    >`select status, sample, password_hash is not null as has from admins where id = ${id}`
  )[0]!

test("수락(정상) — 204 · 세션 쿠키 없음 · 비밀번호 정함(견본 아님) · 아직 초대됨 → 그 비밀번호로 로그인 → 활성 · 감사 기록 행위자 = 초대받은 사람 / 다시 쓰면 409 TOKEN_USED", async () => {
  const id = await invite(await superCookie(), "inv1@example.com", "k-i1")
  const token = await tokenFor("inv1@example.com")
  const r = await accept(token, "invite-pass1")
  assert.equal(r.status, 204)
  assert.equal(r.headers.get("set-cookie"), null)
  assert.deepEqual(await statusOf(id), {
    status: "invited",
    sample: false,
    has: true,
  })
  const [a] = await sql<
    { actor_email: string; action: string }[]
  >`select actor_email, action from audit_log order by n desc limit 1`
  assert.deepEqual(a, {
    actor_email: "inv1@example.com",
    action: "admin.accept",
  })
  const login = await req("POST", "/api/admin/session", {
    email: "inv1@example.com",
    password: "invite-pass1",
  })
  assert.equal(login.status, 204)
  assert.equal((await statusOf(id)).status, "active")
  const again = await accept(token, "invite-pass2")
  assert.equal(again.status, 409)
  assert.equal(again.body.code, "TOKEN_USED")
})

test("만료 — 72시간 안이면 수락 · 73시간 뒤(시험 시계)면 409 TOKEN_EXPIRED · 모르는 토큰도 TOKEN_EXPIRED", async () => {
  const cookie = await superCookie()
  await invite(cookie, "inv2@example.com", "k-i2")
  await invite(cookie, "inv3@example.com", "k-i3")
  await call(null, "POST", "/api/review/clock", { shiftDays: 71 / 24 })
  assert.equal(
    (await accept(await tokenFor("inv2@example.com"), "invite-pass1")).status,
    204
  )
  await call(null, "POST", "/api/review/clock", { shiftDays: 2 / 24 })
  const late = await accept(await tokenFor("inv3@example.com"), "invite-pass1")
  assert.equal(late.status, 409)
  assert.equal(late.body.code, "TOKEN_EXPIRED")
  assert.match(late.body.detail, /다시 보내/)
  assert.equal(
    (await accept("not-a-token", "invite-pass1")).body.code,
    "TOKEN_EXPIRED"
  )
  await call(null, "POST", "/api/review/clock", {})
})

test("비밀번호 규칙 — 짧음 · 숫자만 · 글자만 · 129자는 422(password) · 거절 뒤에도 그 링크로 맞는 비밀번호면 204 / 본문 꼴 400", async () => {
  await invite(await superCookie(), "inv4@example.com", "k-i4")
  const token = await tokenFor("inv4@example.com")
  assert.equal(
    (await req("POST", "/api/admin/invites/accept", { token })).status,
    400
  )
  for (const pw of ["ab12", "12345678", "abcdefgh", `a1${"x".repeat(127)}`]) {
    const r = await accept(token, pw)
    assert.equal(r.status, 422, pw.slice(0, 12))
    assert.deepEqual(
      r.body.errors.map((e: { field: string }) => e.field),
      ["password"]
    )
  }
  assert.equal((await accept(token, "invite-pass1")).status, 204)
})

test("검사 순서(계약) — 본문 꼴 400 → 링크 409 → 비밀번호 규칙 422: 둘이 겹치면 앞의 것(W6 재검토 R-04)", async () => {
  // 죽은 링크 + 빠진 비밀번호 → 400(본문 꼴이 먼저)
  assert.equal(
    (await req("POST", "/api/admin/invites/accept", { token: "not-a-token" }))
      .status,
    400
  )
  // 죽은 링크 + 규칙에 어긋난 비밀번호 → 409(링크가 먼저 — 칸을 고쳐도 소용없다)
  const r = await accept("not-a-token", "ab12")
  assert.equal(r.status, 409)
  assert.equal(r.body.code, "TOKEN_EXPIRED")
})

test("비활성화하면 안 쓴 링크도 못 씀(409 TOKEN_EXPIRED) · 다시 활성화해도 옛 링크는 죽음 · 다시 보내기의 새 링크는 204 · 옛 링크는 TOKEN_EXPIRED", async () => {
  const cookie = await superCookie()
  const id = await invite(cookie, "inv5@example.com", "k-i5")
  const first = await tokenFor("inv5@example.com")
  const patch = (status: string, key: string) =>
    req(
      "PATCH",
      `/api/admin/staff/${id}`,
      { status },
      { cookie, "Idempotency-Key": key }
    )
  assert.equal((await patch("disabled", "k-off")).body.status, "disabled")
  assert.equal((await accept(first, "invite-pass1")).body.code, "TOKEN_EXPIRED")
  assert.equal((await patch("active", "k-on")).body.status, "invited")
  assert.equal((await accept(first, "invite-pass1")).body.code, "TOKEN_EXPIRED")
  const r = await req("POST", `/api/admin/staff/${id}/invite`, undefined, {
    cookie,
    "Idempotency-Key": "k-rs",
  })
  assert.equal(r.status, 200)
  const fresh = await tokenFor("inv5@example.com")
  assert.notEqual(fresh, first)
  assert.equal((await accept(fresh, "invite-pass1")).status, 204)
})

test("다시 보내기 — 활성 계정 409 NOT_INVITED · 운영자 403 · 같은 순간 두 번(다른 키)이어도 살아 있는 링크는 하나(DB 부분 고유 색인 · 계정 줄 잠금)", async () => {
  const cookie = await superCookie()
  const active = await req(
    "POST",
    "/api/admin/staff/U-1001/invite",
    undefined,
    {
      cookie,
      "Idempotency-Key": "k-act",
    }
  )
  assert.equal(active.status, 409)
  assert.equal(active.body.code, "NOT_INVITED")
  const op = await req("POST", "/api/admin/review/login", {
    email: "operator@example.com",
  })
  const opCookie = (op.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  assert.equal(
    (
      await req("POST", "/api/admin/staff/U-1005/invite", undefined, {
        cookie: opCookie,
      })
    ).status,
    403
  )
  // 먼저 한 번 보내 링크 줄을 만들고, 다른 연결이 그 줄을 잡아 두 요청을 한가운데에 세운다(그냥 함께 보내면 겹치지 않는다)
  const first = await req("POST", "/api/admin/staff/U-1005/invite", undefined, {
    cookie,
    "Idempotency-Key": "k-0",
  })
  assert.equal(first.status, 200)
  const hold = await sql.reserve()
  await hold`begin`
  await hold`select 1 from admin_invites where admin_id = 'U-1005' for update`
  const pending = Promise.all(
    ["k-a", "k-b"].map((k) =>
      req("POST", "/api/admin/staff/U-1005/invite", undefined, {
        cookie,
        "Idempotency-Key": k,
      })
    )
  )
  await new Promise((r) => setTimeout(r, 300))
  await hold`commit`
  hold.release()
  const both = await pending
  assert.deepEqual(
    both.map((r) => r.status),
    [200, 200]
  )
  const [live] = await sql<
    { n: number }[]
  >`select count(*)::int as n from admin_invites where admin_id = 'U-1005' and used_at is null`
  assert.equal(live!.n, 1)
})

test("같은 링크로 동시에 두 번 — 하나만 204 · 다른 하나 409 TOKEN_USED(링크 줄 잠금)", async () => {
  await invite(await superCookie(), "inv6@example.com", "k-i6")
  const token = await tokenFor("inv6@example.com")
  const rs = await Promise.all([
    accept(token, "invite-pass1"),
    accept(token, "invite-pass2"),
  ])
  assert.deepEqual(rs.map((r) => r.status).sort(), [204, 409])
  assert.equal(rs.find((r) => r.status === 409)!.body.code, "TOKEN_USED")
})

test("수락과 다시 보내기 · 비활성화가 겹쳐도 교착 없음 — 잠금 순서는 계정 줄 → 링크 줄(W6 재검토 R-03)", async () => {
  const id = await invite(await superCookie(), "inv9@example.com", "k-i9")
  const token = await tokenFor("inv9@example.com")
  // 다른 연결이 다시 보내기 · 비활성화의 순서(계정 줄 → 링크 줄)로 붙잡는다
  const hold = await sql.reserve()
  try {
    await hold`begin`
    await hold`select 1 from admins where id = ${id} for update`
    const pending = accept(token, "invite-pass9")
    await new Promise((r) => setTimeout(r, 300))
    await hold`delete from admin_invites where admin_id = ${id}`
    await hold`commit`
    const r = await pending
    assert.equal(r.status, 409)
    assert.equal(r.body.code, "TOKEN_EXPIRED")
  } finally {
    await hold`rollback`.catch(() => {})
    hold.release()
  }
})

test("관리자 메일은 거래처 메일 목록(testListMails)에 섞이지 않는다 · 관리자 메일 목록은 최근 것부터", async () => {
  const cookie = await superCookie()
  await invite(cookie, "inv7@example.com", "k-i7")
  await invite(cookie, "inv8@example.com", "k-i8")
  const shop = (await call(null, "GET", "/api/review/mails")).body as {
    to: string
  }[]
  assert.ok(!shop.some((m) => m.to.startsWith("inv")))
  const admin = (await req("GET", "/api/admin/review/mails")).body as {
    to: string
  }[]
  assert.deepEqual(
    admin.slice(0, 2).map((m) => m.to),
    ["inv8@example.com", "inv7@example.com"]
  )
})

test("⑯ 초대 메일 — 「비밀번호를 정하기 전에는 로그인할 수 없습니다」(정책 ⑯ 2026-11-10 · 초대만 된 관리자가 로그인부터 시도했다)", async () => {
  await invite(await superCookie(), "inv-w8@example.com", "k-w8")
  const mails = (await req("GET", "/api/admin/review/mails")).body as {
    to: string
    body: string
  }[]
  const m = mails.find((x) => x.to === "inv-w8@example.com")
  assert.match(m?.body ?? "", /비밀번호를 정하기 전에는 로그인할 수 없습니다/)
})
