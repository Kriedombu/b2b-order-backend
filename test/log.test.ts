// 운영 로그 한 줄(src/log.ts) — 등급(severity)이 실린 JSON 한 줄. 등급 없는 글 줄은 운영 로그의 등급 거르기 · 알림에 걸리지 않는다
// 서버를 띄운 시험은 src/server.ts를 import하지 않고 자식 프로세스로 돌린다(시험 DB 규칙 — eslint.config.js)
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { test } from "node:test"

import { logLine } from "../src/log.ts"

function captureStdout(fn: () => void): string[] {
  const out: string[] = []
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  try {
    fn()
  } finally {
    process.stdout.write = write
  }
  return out
}

test("logLine — 등급과 글이 실린 JSON 한 줄(INFO · ERROR)", () => {
  for (const severity of ["INFO", "ERROR"] as const)
    assert.deepEqual(
      captureStdout(() => logLine(severity, "글 — 한 줄")),
      [`${JSON.stringify({ severity, message: "글 — 한 줄" })}\n`]
    )
})

test("서버 직접 실행(src/server.ts) — 시작 줄 INFO · 요청 오류 줄 ERROR(JSON 한 줄) · SIGTERM이면 exit 0", async () => {
  // DB에 닿지 않는 주소로 띄운다(시험 DB · 개발 DB 둘 다 건드리지 않음) — 시작 · 종료는 DB에 붙지 않고, GET /health는 500(처리하지 못한 오류)
  const child = spawn(process.execPath, ["src/server.ts"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      // 입금 기한 작업 · 이미지 정리 작업(시작하자마자 한 번)이 닿지 않는 DB에 오류 줄을 더하지 않게 — 이 시험은 요청 오류 한 줄만 본다
      EXPIRE_JOB: "0",
      IMAGE_SWEEP: "0",
      HOST: "127.0.0.1",
      PORT: "0",
      DATABASE_URL: "postgres://app:app@127.0.0.1:1/unused",
    },
    stdio: ["ignore", "pipe", "inherit"],
  })
  try {
    const lines = createInterface({ input: child.stdout })
    const got: string[] = []
    lines.on("line", (line) => got.push(line))
    const nth = async (n: number) => {
      while (got.length < n)
        await once(lines, "line", { signal: AbortSignal.timeout(10_000) })
      return JSON.parse(got[n - 1] ?? "") as {
        severity?: unknown
        message?: unknown
      }
    }
    const first = await nth(1)
    assert.equal(first.severity, "INFO")
    const url = /^듣는 중 (http:\/\/127\.0\.0\.1:\d+)$/.exec(
      String(first.message)
    )?.[1]
    assert.ok(url, String(first.message))
    const res = await fetch(`${url}/health`)
    assert.equal(res.status, 500)
    const error = await nth(2)
    assert.equal(error.severity, "ERROR")
    assert.match(String(error.message), /^요청 실패 GET \/health — /)
    const exited = once(child, "exit")
    child.kill("SIGTERM")
    const [code] = (await exited) as [number | null]
    assert.equal(code, 0)
  } finally {
    child.kill("SIGKILL")
  }
})
