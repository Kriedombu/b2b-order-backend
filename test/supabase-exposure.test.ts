// Supabase 노출 점검(scripts/check-supabase-exposure.ts)의 판정 — 권한(grant)과 RLS를 둘 다 본다 · anon이 실제로 줄을 읽으면 무조건 열림
import assert from "node:assert/strict"
import { test } from "node:test"

import { verdict, type TableRow } from "../scripts/check-supabase-exposure.ts"

const row = (o: Partial<TableRow>): TableRow => ({
  table: "accounts",
  kind: "r",
  rls: false,
  anon: [],
  authenticated: [],
  ...o,
})

test("노출 판정 — 권한 없음 = 닫힘 · 권한 + RLS 꺼짐 = 열림(쓰기 표시) · 권한 + RLS 켜짐 = 중간 · 실제로 읽히면 열림", () => {
  assert.equal(verdict(row({})).level, "closed")
  assert.equal(verdict(row({}), { status: 401, note: "x" }).level, "closed")
  const open = verdict(row({ anon: ["SELECT", "INSERT"] }))
  assert.equal(open.level, "open")
  assert.match(open.text, /쓰기 권한 포함/)
  assert.doesNotMatch(verdict(row({ anon: ["SELECT"] })).text, /쓰기 권한 포함/)
  assert.equal(verdict(row({ anon: ["SELECT"], rls: true })).level, "rls")
  assert.equal(
    verdict(row({ anon: ["SELECT"], rls: true }), { status: 200, rows: 0 })
      .level,
    "rls"
  )
  // 카탈로그가 닫혀 보여도 HTTP로 줄이 나오면 열림(뷰 · 함수 경유 등)
  assert.equal(
    verdict(row({ rls: true }), { status: 200, rows: 1 }).level,
    "open"
  )
})
