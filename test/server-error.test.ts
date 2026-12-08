// 처리하지 못한 오류(D13 · 계약 1.7.0 ServerError) — 500 problem+json code INTERNAL. 전에는 text/plain이라 두 웹이 「연결이 끊겼어요」로 보였다
// 던지는 경로는 이 시험 안에서만 붙인다(앱 코드에 시험용 경로를 두지 않는다)
import assert from "node:assert/strict"
import { test } from "node:test"

import { useShop } from "./shop-helpers.ts"

const { app } = await useShop()
app.get("/api/__boom", () => {
  throw new Error("시험 오류")
})
app.get("/api/admin/__boom", () => {
  throw new Error("시험 오류")
})

const boom = async (path: string) => {
  const res = await app.request(path)
  return {
    status: res.status,
    type: res.headers.get("content-type") ?? "",
    body: (await res.json()) as Record<string, unknown>,
  }
}

test("사용자 표면 — 500 problem+json INTERNAL · 사용자 웹 문구(common INTERNAL) · 오류 글은 응답에 없다", async () => {
  const r = await boom("/api/__boom")
  assert.equal(r.status, 500)
  assert.match(r.type, /application\/problem\+json/)
  assert.equal(r.body.code, "INTERNAL")
  assert.equal(r.body.type, "/problems/internal")
  assert.equal(r.body.title, "일시적인 오류가 생겼습니다")
  assert.doesNotMatch(JSON.stringify(r.body), /시험 오류/)
})

test("어드민 표면 — 같은 코드 · 어드민 어조(어드민 SERVER_PROBLEM과 같은 글)", async () => {
  const r = await boom("/api/admin/__boom")
  assert.equal(r.status, 500)
  assert.match(r.type, /application\/problem\+json/)
  assert.equal(r.body.code, "INTERNAL")
  assert.equal(r.body.title, "일시적인 오류가 발생했습니다")
  assert.equal(
    r.body.detail,
    "서버에서 요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주십시오. 문제가 계속되면 관리자에게 문의해 주십시오."
  )
})
