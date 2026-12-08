// 운영 명령 sentry-test(W7 · 검수 8-2) — 가짜 수신기(로컬 HTTP)를 DSN으로 주고 명령을 자식 프로세스로 돌린다. DB에 닿지 않는다(닿지 않는 주소로도 끝난다)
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
      bodies.push(body)
      res.writeHead(200, { "content-type": "application/json" }).end("{}")
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  return { bodies, port, close: () => server.close() }
}

async function ops(env: Record<string, string>) {
  const child = spawn(process.execPath, ["scripts/ops.ts", "sentry-test"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      DATABASE_URL: "postgres://app:app@127.0.0.1:1/unused",
      DB_CONNECT_TIMEOUT: "1",
      SENTRY_DSN: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let out = ""
  child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")))
  child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")))
  const [code] = (await once(child, "exit")) as [number | null]
  return { code, out }
}

test("SENTRY_DSN이 있으면 시험 오류 한 건 · 환경 이름 · exit 0", async () => {
  const r = await receiver()
  try {
    const { code, out } = await ops({
      SENTRY_DSN: `http://publickey@127.0.0.1:${r.port}/1`,
      SENTRY_ENVIRONMENT: "staging",
    })
    assert.equal(code, 0, out)
    assert.match(out, /Sentry 시험 오류 보냄 — 환경 staging/)
    const events = r.bodies.filter((b) => b.includes('"type":"event"'))
    assert.equal(events.length, 1)
    assert.match(events[0] ?? "", /Sentry 시험 오류 — 운영 명령 sentry-test/)
    assert.match(events[0] ?? "", /"environment":"staging"/)
  } finally {
    r.close()
  }
})

test("SENTRY_DSN이 없으면 exit 1 · 아무것도 보내지 않는다", async () => {
  const { code, out } = await ops({})
  assert.equal(code, 1)
  assert.match(out, /SENTRY_DSN이 없다/)
})
