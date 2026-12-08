// 예약 Job 실패가 오류 추적으로 간다(검수 8-3 — Scheduler는 Job 안의 실패를 모른다) — 가짜 수신기를 DSN으로 · 닿지 않는 DB로 덤프를 돌린다. 주소의 비밀번호는 이벤트에 없다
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

async function run(script: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [script], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      DB_CONNECT_TIMEOUT: "1",
      STORAGE: "fs",
      SENTRY_DSN: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout.resume()
  child.stderr.resume()
  const [code] = (await once(child, "exit")) as [number | null]
  return code
}

const DOWN = "postgres://job:job-secret-pw@127.0.0.1:1/unused"

for (const script of ["scripts/db-backup.ts", "scripts/image-sweep.ts"])
  test(`${script} 실패 — exit 1 · 이벤트 한 건 · 비밀번호 없음`, async () => {
    const r = await receiver()
    try {
      const code = await run(script, {
        DATABASE_URL: DOWN,
        SENTRY_DSN: `http://publickey@127.0.0.1:${r.port}/1`,
        SENTRY_ENVIRONMENT: "staging",
      })
      assert.equal(code, 1)
      const events = r.bodies.filter((b) => b.includes('"type":"event"'))
      assert.equal(events.length, 1)
      assert.ok(!r.bodies.join("\n").includes("job-secret-pw"))
    } finally {
      r.close()
    }
  })
