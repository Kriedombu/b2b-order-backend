// 운영 명령 — 어드민 화면으로 할 수 없는 일을 명령 하나로(한 트랜잭션 · 주체 먼저 잠금 · 기록에는 때 · 누가(OS 사용자) · 어디서(호스트) · 명령 · 대상 id만)
// 운영 DB에 할 때는 접속 정보를 비밀 저장소에서 바로 넘긴다(docs/operations/운영-명령.md). 메일은 설정(MAIL_URL · MAIL_SECRET)대로 바로 보낸다
// 사용(status — 메일 상태 · 토큰 가림 · 사진 큐 · DB 연결 수 — 수 · 불린만):
//   node --env-file-if-exists=.env scripts/ops.ts invite-owner <이메일> <이름>   첫 최고 관리자 초대(견본이 아닌 최고 관리자가 없을 때만 — 초대 메일의 링크로 비밀번호를 정한다)
//   node --env-file-if-exists=.env scripts/ops.ts sentry-test                     오류 추적에 시험 오류 한 건(검수 8-2 「받았다」 확인 — DB를 쓰지 않음 · SENTRY_DSN · SENTRY_ENVIRONMENT)
import { hostname, userInfo } from "node:os"

import { inviteOwner, reinviteOwner } from "../src/admin/platform.ts"
import { loadConfig } from "../src/config.ts"
import { sql } from "../src/db.ts"
import { opsStatus } from "../src/ops-status.ts"
import { reportError, startSentry, stopSentry } from "../src/sentry.ts"
import { kickMail, mailIdle } from "../src/shop/mail.ts"

const [command, ...args] = process.argv.slice(2)
/** 누가 · 어디서 — Cloud Run Job으로 돌리면 컨테이너 사용자라 뜻이 없다 → 부른 사람이 OPS_ACTOR(gcloud 계정 등)를 준다 */
const operator = {
  name: "운영 명령",
  email: `ops:${process.env.OPS_ACTOR || `${userInfo().username}@${hostname()}`}`,
}

try {
  if (command === "invite-owner") {
    const [email, ...name] = args
    if (!email || !name.length)
      throw new Error("사용: scripts/ops.ts invite-owner <이메일> <이름>")
    const r = await inviteOwner(sql, { email, name: name.join(" ") }, operator)
    if (!r.ok) {
      console.error(`✖ 첫 관리자 초대 — ${r.reason}`)
      process.exitCode = 1
    } else {
      await kickMail(sql)
      await mailIdle()
      const [m] = await sql<{ status: string; last_error: string | null }[]>`
        select status, last_error from mail_outbox where audience = 'admin' order by id desc limit 1`
      console.log(
        `✔ 첫 관리자 초대 ${r.id} — 초대 메일 ${m?.status ?? "없음"}${m?.last_error ? ` · ${m.last_error}` : ""}`
      )
    }
  } else if (command === "reinvite-owner") {
    const [email] = args
    if (!email) throw new Error("사용: scripts/ops.ts reinvite-owner <이메일>")
    const r = await reinviteOwner(sql, { email }, operator)
    if (!r.ok) {
      console.error(`✖ 다시 초대 — ${r.reason}`)
      process.exitCode = 1
    } else {
      await kickMail(sql)
      await mailIdle()
      const [m] = await sql<{ status: string; last_error: string | null }[]>`
        select status, last_error from mail_outbox where audience = 'admin' order by id desc limit 1`
      console.log(
        `✔ 다시 초대 ${r.id} — 초대 메일 ${m?.status ?? "없음"}${m?.last_error ? ` · ${m.last_error}` : ""}`
      )
    }
  } else if (command === "sentry-test") {
    const { sentryDsn, sentryEnvironment } = loadConfig()
    if (!startSentry(sentryDsn, sentryEnvironment)) {
      console.error("✖ Sentry 시험 — SENTRY_DSN이 없다")
      process.exitCode = 1
    } else {
      const mark = `ops-${new Date().toISOString()}`
      reportError(
        new Error(
          `Sentry 시험 오류 — 운영 명령 sentry-test ${mark}(무시해도 됨)`
        )
      )
      await stopSentry()
      console.log(
        `✔ Sentry 시험 오류 보냄 — 환경 ${sentryEnvironment} · ${mark} — Sentry 「Issues」에서 이 글로 찾는다`
      )
    }
  } else if (command === "status") {
    console.log(JSON.stringify(await opsStatus(sql)))
  } else {
    console.error(
      "명령: invite-owner <이메일> <이름> · reinvite-owner <이메일> · sentry-test · status"
    )
    process.exitCode = 2
  }
} finally {
  await sql.end()
}
