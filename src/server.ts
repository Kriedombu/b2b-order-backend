// 서버 — Node에서 Hono 앱을 띄운다(@hono/node-server). 직접 실행하면(pnpm start · dev) 설정의 주소 · 포트로 듣는다
// start · stop은 게이트(scripts/check-health.ts)도 쓴다 — 포트 0이면 OS가 빈 포트를 고른다
// 시작 · 오류 줄은 등급 있는 JSON 한 줄(src/log.ts)
import type { AddressInfo } from "node:net"

import { serve, type ServerType } from "@hono/node-server"

import { app } from "./app.ts"
import { loadConfig } from "./config.ts"
import { sql } from "./db.ts"
import { logLine } from "./log.ts"
import { startSentry, stopSentry } from "./sentry.ts"
import { startImageSweep } from "./images.ts"
import { startExpireJob } from "./shop/jobs.ts"
import { mailIdle } from "./shop/mail.ts"
import { getStore } from "./storage.ts"

export async function start(
  port: number,
  host = "127.0.0.1"
): Promise<{ server: ServerType; url: string }> {
  const server = serve({ fetch: app.fetch, port, hostname: host })
  await new Promise<void>((resolve) => server.once("listening", resolve))
  const { port: actual } = server.address() as AddressInfo
  return { server, url: `http://${host}:${actual}` }
}

/** 듣기를 멈추고 DB 연결을 닫고, 오류 추적이 켜져 있으면 못 보낸 것을 보낸다 */
export async function stop(server: ServerType): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await sql.end()
  await stopSentry()
}

if (import.meta.main) {
  const {
    host,
    port,
    sentryDsn,
    sentryEnvironment,
    reviewMode,
    expireJob,
    imageSweep,
  } = loadConfig()
  startSentry(sentryDsn, sentryEnvironment)
  const { server, url } = await start(port, host)
  logLine(
    "INFO",
    `듣는 중 ${url}${reviewMode ? " · 검토 모드(시험 약속 열림)" : ""}`
  )
  // 입금 기한 작업 — 일반 실행만 5분마다(검토 모드는 시험 약속으로만)
  const stopJob =
    reviewMode || !expireJob ? async () => {} : startExpireJob(sql)
  // 이미지 정리 작업(삭제 큐 — src/images.ts) — 같은 규칙(검토 모드는 시험 약속으로만)
  const stopSweep =
    reviewMode || !imageSweep
      ? async () => {}
      : startImageSweep(sql, getStore())
  const shutdown = () => {
    // 보내는 중인 메일도 끝까지(배포처는 SIGTERM 뒤 몇 초를 준다 — 못 보낸 것은 다음 예약 작업이 보낸다)
    Promise.all([stopJob(), stopSweep(), mailIdle()])
      .then(() => stop(server))
      .then(
        () => process.exit(0),
        (error: unknown) => {
          logLine(
            "ERROR",
            `종료 실패 — ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
          )
          process.exit(1)
        }
      )
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}
