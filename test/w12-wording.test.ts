// 6차 고침 12(답 → 답변 · 담당자 답 → 담당자 답변) · 22(정지 풀기 → 정지 해제) — 백엔드 글
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"

import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

test("FAQ 답변 칸 — 짧으면 「답변은 2자 이상 적어 주십시오.」", async () => {
  const r = await admin(
    "/faqs",
    { category: "주문", question: "질문입니다", answer: " " },
    "wd-1"
  )
  assert.equal(r.status, 422, r.text)
  const e = r.body.errors.find((x: { field: string }) => x.field === "answer")
  assert.equal(e.message, "답변은 2자 이상 적어 주십시오.")
})

test("견적서 담당자 답변 — 글이 아니면 400 「담당자 답변(reply)」 · 1,001자 422 「담당자 답변은」", async () => {
  const until = new Date(Date.now() + 5 * 86_400_000).toISOString()
  const lines = [
    { productId: "bx-0103", quotedPackPrice: 1000 },
    { productId: "bx-0105", quotedPackPrice: 1000 },
  ]
  const bad = await admin(
    "/quotes/qt-01/offer",
    { lines, validUntil: until, reply: 3 },
    "wd-2"
  )
  assert.equal(bad.status, 400, bad.text)
  assert.match(bad.body.detail, /^담당자 답변\(reply\)/)
  const long = await admin(
    "/quotes/qt-01/offer",
    { lines, validUntil: until, reply: "가".repeat(1001) },
    "wd-3"
  )
  assert.equal(long.status, 422, long.text)
  assert.ok(
    long.body.errors.some((x: { message: string }) =>
      x.message.startsWith("담당자 답변은 1,000자까지")
    )
  )
})

test("정지 해제 — 거래 중인 거래처를 해제하면 409 「이미 정지 해제되었을 수 있습니다」", async () => {
  const r = await admin(`/accounts/${H}/resume`, {}, "wd-4")
  assert.equal(r.status, 409, r.text)
  assert.match(r.body.detail, /이미 정지 해제되었을 수 있습니다/)
})

test("옛 말이 백엔드 글에 남지 않음 — 「담당자 답(」 · 「정지를 풀」 · 「정지를 푼」", () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url))
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((f) => {
      const p = path.join(d, f)
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []
    })
  const hits = walk(root).flatMap((p) =>
    readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
      .filter((l) => /담당자 답[(은을이]|정지를 풀|정지를 푼|"답"/.test(l))
      .map((l) => `${path.basename(p)}: ${l.trim()}`)
  )
  assert.deepEqual(hits, [])
})
