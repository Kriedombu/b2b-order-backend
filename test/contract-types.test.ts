// 계약 값 목록(src/contract-types.ts)이 계약 원본(contract/openapi.yaml)의 enum과 순서까지 같은가 — 거절 enum은 「순서가 우선순위」라 순서도 판정이다
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { CONTRACT_ENUMS } from "../src/contract-types.ts"

const lines = readFileSync(
  new URL("../contract/openapi.yaml", import.meta.url),
  "utf8"
).split("\n")

/** components.schemas의 이름 → enum 값(사용자 웹 scripts/check-flow.mjs contractEnum과 같은 읽기) */
function contractEnum(name: string): string[] {
  const start = lines.indexOf(`    ${name}:`)
  assert.ok(start >= 0, `계약에 ${name}이 없다`)
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,4}\S/.test(line)) break
    const m = /^\s+enum:\s*\[(.*)\]\s*$/.exec(line)
    if (m) return (m[1] ?? "").split(",").map((v) => v.trim())
  }
  // 줄마다 「- 값」으로 쓴 enum(AuditAction)
  const at = lines.findIndex((l, i) => i > start && /^\s+enum:\s*$/.test(l))
  if (at < 0) return []
  const out: string[] = []
  for (const line of lines.slice(at + 1)) {
    const m = /^\s+- (\S+)\s*$/.exec(line)
    if (!m) break
    out.push(m[1]!)
  }
  return out
}

test("값 목록 = 계약 enum(순서까지)", () => {
  for (const [name, values] of Object.entries(CONTRACT_ENUMS))
    assert.deepEqual([...values], contractEnum(name), name)
})
