// 거래 시험 도우미 — 검토 모드로 앱 · 시험 DB를 받고(시험 약속 · 시험 시계가 열린다), 시드를 넣고, 계정마다 시험 로그인 쿠키를 받는다
// 설정은 앱을 불러오기 전에(src/config.ts는 불러올 때 읽는다) — 그래서 이 파일을 시험 파일 맨 위에서 부른다
import assert from "node:assert/strict"

import { useTestDb } from "./helpers.ts"

/** 본문 — JSON이 아니면(500 기본 문구 등) 글 그대로 */
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export async function useShop() {
  process.env.REVIEW_MODE = "1"
  const { sql, app } = await useTestDb()
  // 관리자 견본을 파일마다 한 번 — 거래처 리셋(/api/review/reset)은 관리자를 넣지 않는다. 빈 시험 DB(CI)에서
  // 어드민 리셋을 부르지 않는 파일이 맨 앞에 돌면 시험 로그인이 400이었다(로컬은 앞 실행이 남긴 관리자로 초록 — 2026-11-15)
  const { seedAdmin } = await import("../src/admin/seed.ts")
  await sql.begin((tx) => seedAdmin(tx))
  const cookies = new Map<string, string>()

  /** 계정 id → 시험 로그인 쿠키(한 번 받아 쓴다 — 세션은 리셋에도 남는다) */
  async function cookieOf(user: string): Promise<string> {
    const have = cookies.get(user)
    if (have) return have
    const res = await app.request("/api/review/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: user }),
    })
    assert.equal(res.status, 204, `시험 로그인 ${user}`)
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    cookies.set(user, cookie)
    return cookie
  }

  /** 계약 연산 하나 — user가 null이면 손님. 본문은 JSON */
  async function call(
    user: string | null,
    method: string,
    path: string,
    body?: unknown,
    key?: string
  ) {
    const res = await app.request(path, {
      method,
      headers: {
        ...(user ? { cookie: await cookieOf(user) } : {}),
        "content-type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return {
      status: res.status,
      type: res.headers.get("content-type") ?? "",
      text,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다(모양은 사용자 웹 판정 표의 응답 ↔ 계약 대조가 잰다)
      body: (text ? parse(text) : null) as any,
    }
  }

  const reset = async () => {
    const res = await app.request("/api/review/reset", { method: "POST" })
    assert.equal(res.status, 204)
  }

  /** 주문 본문의 동의(1.10.0 R07 — terms · privacy의 지금 판 모두) */
  const agreed = async () =>
    (
      (await call(null, "GET", "/api/settings")).body as {
        documents: { doc: string; version: string }[]
      }
    ).documents.map((d) => ({ doc: d.doc, version: d.version }))

  return { sql, app, call, reset, cookieOf, agreed }
}

/** 어드민 연산 부르기(검토 모드 시험 로그인 — 이메일로) — body가 undefined면 GET. state는 검토 상태(x-review-state) */
export function adminCaller(
  app: {
    request: (path: string, init?: RequestInit) => Response | Promise<Response>
  },
  email = "admin@example.com"
) {
  let cookie = ""
  return async (
    path: string,
    body?: unknown,
    key?: string,
    state?: string,
    method?: string
  ) => {
    if (!cookie) {
      const r = await app.request("/api/admin/review/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      })
      assert.equal(r.status, 204, `어드민 시험 로그인 ${email}`)
      cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    }
    const r = await app.request(`/api/admin${path}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        cookie,
        "content-type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
        ...(state ? { "x-review-state": state } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await r.text()
    return {
      status: r.status,
      text,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 시험은 응답 칸을 바로 읽는다(모양은 어드민 판정 표의 응답 ↔ 계약 대조가 잰다)
      body: (text ? parse(text) : null) as any,
    }
  }
}

export const H = "acc-hanbit"
export const D = "acc-dawon"
export const PENDING = "acc-saebom"
export const SHIP = {
  receiver: "김하나",
  phone: "010-0000-0001",
  zip: "10010",
  address: "경기도 김포시 견본로 12",
  detail: null,
}
