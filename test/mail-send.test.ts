// 메일 발송(W7 1c — D3 마 · R-05) — 쌓은 메일을 응답 뒤 보낸다 · 실패는 다시(간격 늘림) · 상한 · 받지 않는 요청은 그만둠 · 보내거나 그만두면 토큰 가림 · 여럿이 보내도 한 통은 한 번
// 일반 실행(검토 모드 꺼짐) · 발송 수단 설정(가짜 수신으로 바꿔 끼운다 — 실제 Apps Script는 W7 배포 확인에서 잰다) · 입금 기한 작업은 예약 작업 주소로
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { seed } from "../src/seed.ts"
import {
  appsScriptSender,
  deliverMails,
  isReservedAddress,
  kickMail,
  MAIL_TRIES,
  mailIdle,
  maskTokens,
  type OutMail,
  type SendResult,
  setMailSender,
} from "../src/shop/mail.ts"
import { useTestDb } from "./helpers.ts"

const JOB = "j".repeat(40)
const MAIL_SECRET = "m".repeat(40)
Object.assign(process.env, {
  REVIEW_MODE: "0",
  EXPIRE_JOB: "0",
  IMAGE_SWEEP: "0",
  JOB_SECRET: JOB,
  MAIL_URL: "https://mail.example/exec",
  MAIL_SECRET,
})
const { app, sql } = await useTestDb()

/** 가짜 수신 — 받은 메일을 모으고, 다음 결과를 고를 수 있다 */
const inbox: OutMail[] = []
let next: () => SendResult = () => ({ ok: true })
setMailSender(async (m) => {
  inbox.push(m)
  return next()
})
/** 시드 계정은 남겨 둔 도메인(example.com)이라 보내지 않는다 — 보내는 갈래를 보려고 한빛 · 다원 주소를 바꾼다 */
const REAL = "buyer@hanbit-pack.co.kr"
beforeEach(async () => {
  await seed(sql, Date.now())
  // 거래 알림은 담당자 이메일로 간다(6차 고침 10) — 두 주소를 함께 바꾼다
  await sql`update accounts set email = ${REAL}, manager_email = ${REAL} where email = 'hanbit@example.com'`
  inbox.length = 0
  next = () => ({ ok: true })
})

const rowOf = async (id: string) =>
  (
    await sql<
      {
        status: string
        attempts: number
        body: string
        last_error: string | null
        delivered: boolean
        wait_s: number
      }[]
    >`select status, attempts, body, last_error, delivered_at is not null as delivered,
        extract(epoch from next_try_at - now())::int as wait_s
      from mail_outbox where id = ${id}::bigint`
  )[0]!
const lastId = async () =>
  (await sql<{ id: string }[]>`select max(id)::text as id from mail_outbox`)[0]!
    .id
const queue = async (body = "본문") =>
  (
    await sql<{ id: string }[]>`
      insert into mail_outbox (to_addr, subject, body, sent_at)
      values ('a@mail.co.kr', '제목', ${body}, now()) returning id::text as id`
  )[0]!.id

test("비밀번호 재설정 — 응답 뒤 바로 보낸다 · 받은 본문엔 토큰 · 표의 본문은 가림(R-05) · sent", async () => {
  const res = await app.request("/api/password-reset/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: REAL }),
  })
  assert.equal(res.status, 202)
  await mailIdle()
  assert.equal(inbox.length, 1)
  assert.equal(inbox[0]!.to, REAL)
  assert.match(inbox[0]!.body, /password-reset\?token=[\w-]{20,}/)
  const row = await rowOf(inbox[0]!.id)
  assert.equal(row.status, "sent")
  assert.equal(row.delivered, true)
  assert.equal(row.attempts, 1)
  assert.match(row.body, /token=\*\*\*$/)
  assert.ok(!row.body.includes(inbox[0]!.body.split("token=")[1]!))
})

test("실패하면 다시 — 시도 1 · 오류 이름만 · 다음 시도는 1분 뒤 · 차례가 되면 보낸다", async () => {
  next = () => ({ ok: false, error: "http_500", permanent: false })
  const id = await queue("링크 /invite#token=abc_DEF-1")
  await kickMail(sql)
  let row = await rowOf(id)
  assert.equal(row.status, "pending")
  assert.equal(row.attempts, 1)
  assert.equal(row.last_error, "http_500")
  assert.ok(row.wait_s > 50 && row.wait_s <= 60, `${row.wait_s}`)
  assert.match(row.body, /token=abc_DEF-1/) // 아직 보내지 않았다 — 가리지 않음
  // 차례가 오기 전에는 다시 집지 않는다
  await kickMail(sql)
  assert.equal(inbox.length, 1)
  await sql`update mail_outbox set next_try_at = now() where id = ${id}::bigint`
  next = () => ({ ok: true })
  await kickMail(sql)
  row = await rowOf(id)
  assert.equal(row.status, "sent")
  assert.equal(row.attempts, 2)
  assert.equal(row.last_error, null)
  assert.equal(row.body, "링크 /invite#token=***")
})

test("상한 · 받지 않는 요청 — 그만둠(failed) · 토큰 가림 · 그 뒤 보내지 않는다", async () => {
  next = () => ({ ok: false, error: "quota_exceeded", permanent: false })
  const tired = await queue("token=t1")
  await sql`update mail_outbox set attempts = ${MAIL_TRIES - 1} where id = ${tired}::bigint`
  await kickMail(sql)
  const t = await rowOf(tired)
  assert.equal(t.status, "failed")
  assert.equal(t.attempts, MAIL_TRIES)
  assert.equal(t.body, "token=***")
  next = () => ({ ok: false, error: "bad_request", permanent: true })
  const bad = await queue("token=t2")
  await kickMail(sql)
  assert.equal((await rowOf(bad)).status, "failed")
  assert.equal((await rowOf(bad)).attempts, 1)
  await sql`update mail_outbox set next_try_at = now() - interval '1 hour'`
  inbox.length = 0
  await kickMail(sql)
  assert.equal(inbox.length, 0)
})

test("보내는 쪽이 던져도(시간 초과 등) 다시 보낼 차례로 — 오류 이름", async () => {
  const id = await queue()
  setMailSender(async () => {
    throw Object.assign(new Error("늦음"), { name: "TimeoutError" })
  })
  try {
    await kickMail(sql)
  } finally {
    setMailSender(async (m) => {
      inbox.push(m)
      return next()
    })
  }
  const row = await rowOf(id)
  assert.equal(row.status, "pending")
  assert.equal(row.last_error, "TimeoutError")
})

test("발송 수단이 생기기 전에 쌓인 줄(skipped)은 보내지 않는다", async () => {
  const id = await queue()
  await sql`update mail_outbox set status = 'skipped' where id = ${id}::bigint`
  await kickMail(sql)
  assert.equal(inbox.length, 0)
})

test("여럿이 함께 보내도 한 통은 한 번 — 붙잡기(skip locked)", async () => {
  const ids = await Promise.all([1, 2, 3, 4, 5].map(() => queue()))
  const got: string[] = []
  const slow = async (m: OutMail): Promise<SendResult> => {
    got.push(m.id)
    await new Promise((r) => setTimeout(r, 30))
    return { ok: true }
  }
  const rs = await Promise.all([
    deliverMails(sql, slow, 2),
    deliverMails(sql, slow, 2),
    deliverMails(sql, slow, 2),
  ])
  await deliverMails(sql, slow)
  assert.deepEqual([...got].sort(), [...ids].sort())
  assert.equal(
    rs.reduce((a, r) => a + r.sent, 0),
    ids.length
  )
})

test("예약 작업 POST /jobs/expire — 자동 취소 메일까지 보낸다", async () => {
  const res = await app.request("/jobs/expire", {
    method: "POST",
    headers: { "x-internal-secret": JOB },
  })
  assert.deepEqual(await res.json(), { canceled: 1 })
  assert.equal(inbox.length, 1)
  assert.match(inbox[0]!.subject, /입금 기한이 지나 주문이 취소되었습니다/)
  assert.equal((await rowOf(await lastId())).status, "sent")
})

test("Apps Script로 보내기 — POST JSON(공유 비밀 · id · 받는 주소 · 제목 · 본문) · 넘김을 따라감 · 본문 ok · error로 판정", async () => {
  const seen: { url: string; init: RequestInit }[] = []
  let reply: () => Response = () => Response.json({ ok: true, remaining: 99 })
  const send = appsScriptSender(
    "https://mail.example/exec",
    MAIL_SECRET,
    (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return reply()
    }) as typeof fetch
  )
  const mail = { id: "7", to: "a@mail.co.kr", subject: "제", body: "본" }
  assert.deepEqual(await send(mail), { ok: true })
  assert.equal(seen[0]!.url, "https://mail.example/exec")
  assert.equal(seen[0]!.init.method, "POST")
  assert.equal(seen[0]!.init.redirect, "follow")
  assert.ok(seen[0]!.init.signal instanceof AbortSignal)
  assert.deepEqual(JSON.parse(seen[0]!.init.body as string), {
    secret: MAIL_SECRET,
    ...mail,
  })
  const cases: [() => Response, SendResult][] = [
    [
      () => Response.json({ ok: false, error: "unauthorized" }),
      { ok: false, error: "unauthorized", permanent: false },
    ],
    [
      () => Response.json({ ok: false, error: "bad_request" }),
      { ok: false, error: "bad_request", permanent: true },
    ],
    [
      () => new Response("<html>로그인</html>"),
      { ok: false, error: "not_json", permanent: false },
    ],
    [
      () => new Response("x", { status: 500 }),
      { ok: false, error: "http_500", permanent: false },
    ],
  ]
  for (const [r, want] of cases) {
    reply = r
    assert.deepEqual(await send(mail), want)
  }
  reply = () => {
    throw new TypeError("fetch failed")
  }
  assert.deepEqual(await send(mail), {
    ok: false,
    error: "TypeError",
    permanent: false,
  })
})

test("토큰 가리기 — 재설정 ?token= · 초대 #token= 모두 · 나머지 글은 그대로", () => {
  assert.equal(
    maskTokens("a /password-reset?token=Ab_-9 b /invite#token=x1 c"),
    "a /password-reset?token=*** b /invite#token=*** c"
  )
})

test("남겨 둔 도메인(시드 견본 …@example.com · .test 등)은 보내지 않는다 — skipped · 토큰 가림", async () => {
  const id = (
    await sql<{ id: string }[]>`
      insert into mail_outbox (to_addr, subject, body, sent_at)
      values ('dawon@example.com', '제목', 'token=zz', now()) returning id::text as id`
  )[0]!.id
  await kickMail(sql)
  assert.equal(inbox.length, 0)
  const row = await rowOf(id)
  assert.equal(row.status, "skipped")
  assert.equal(row.last_error, "reserved_domain")
  assert.equal(row.body, "token=***")
  for (const a of [
    "x@example.com",
    "x@sub.example.org",
    "x@a.test",
    "x@b.invalid",
    "x@localhost",
    "x@shop.example",
  ])
    assert.equal(isReservedAddress(a), true, a)
  // 남겨 두지 않은 도메인 — 실제 회사 · 메일 서비스 꼴(가상 회사 도메인) · example이 이름에만 든 것
  for (const a of [
    "x@daren.co.kr",
    "x@example.co.kr",
    "x@notexample.com",
    "x@test.co.kr",
  ])
    assert.equal(isReservedAddress(a), false, a)
})
