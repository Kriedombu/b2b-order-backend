// 오류 추적(Sentry) — 가짜 수신기(로컬 HTTP)를 DSN으로 주고 서버를 자식 프로세스로 띄운다(시험 DB 규칙 — src/server.ts를 import하지 않는다).
// DB는 닿지 않는 포트(1)라 GET /health가 처리하지 못한 오류(500)가 된다 → 이벤트 한 건. DSN이 없으면 0건
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"

async function receiver() {
  const bodies: string[] = []
  const server = createServer((req: IncomingMessage, res) => {
    let body = ""
    req.on("data", (c: Buffer) => (body += c.toString("utf8")))
    req.on("end", () => {
      bodies.push(`${req.url ?? ""}\n${body}`)
      res.writeHead(200, { "content-type": "application/json" }).end("{}")
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  return { bodies, port, close: () => server.close() }
}

async function runServer(env: Record<string, string>) {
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
      DB_CONNECT_TIMEOUT: "1",
      SENTRY_DSN: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "inherit"],
  })
  let out = ""
  child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")))
  const deadline = Date.now() + 10_000
  while (!/듣는 중 (http:\S+?)"/.test(out)) {
    if (Date.now() > deadline) throw new Error(`시작 줄이 없다: ${out}`)
    await new Promise((r) => setTimeout(r, 50))
  }
  const url = /듣는 중 (http:\S+?)"/.exec(out)?.[1] ?? ""
  // 비밀 · 개인정보가 이벤트에 실리지 않는지 보려고 쿠키 · 머리글 · 질의를 붙인다
  const res = await fetch(`${url}/health?email=leak-query@example.com`, {
    headers: {
      cookie: "session=leak-cookie-value",
      "x-internal-secret": "leak-secret-value-0123456789abcdef",
      authorization: "Bearer leak-token-value",
    },
  })
  assert.equal(res.status, 500)
  const exited = once(child, "exit")
  child.kill("SIGTERM")
  const [code] = (await exited) as [number | null]
  assert.equal(code, 0)
}

test("SENTRY_DSN이 있으면 처리하지 못한 요청 오류가 이벤트 한 건으로 간다(종료 때 비움)", async () => {
  const r = await receiver()
  try {
    await runServer({ SENTRY_DSN: `http://publickey@127.0.0.1:${r.port}/1` })
    const events = r.bodies.filter((b) => b.includes('"type":"event"'))
    assert.equal(events.length, 1, r.bodies.join("\n---\n").slice(0, 500))
    assert.match(events[0] ?? "", /\/api\/1\/envelope\//)
    for (const leak of [
      "leak-cookie-value",
      "leak-secret-value",
      "leak-token-value",
      "leak-query@example.com",
    ])
      assert.ok(!r.bodies.join("\n").includes(leak), `이벤트에 ${leak}`)
  } finally {
    r.close()
  }
})

test("SENTRY_DSN이 없으면 아무것도 보내지 않는다", async () => {
  const r = await receiver()
  try {
    await runServer({})
    assert.equal(r.bodies.length, 0)
  } finally {
    r.close()
  }
})
