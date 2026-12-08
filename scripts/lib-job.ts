// 예약 Job(매일 덤프 · 사진 정리)의 실패를 오류 추적으로 — Scheduler는 Job을 시작시키는 호출까지만 보므로 Job 안의 실패를 모른다(검수 8-3). 값은 환경 변수로만(SENTRY_DSN · SENTRY_ENVIRONMENT)
// 실패면 이벤트 한 건 · exit 1. 보내는 것은 오류 이름 · 메시지 · 스택뿐(src/sentry.ts) — 주소의 비밀번호는 오류 글에 넣지 않는다(scripts/lib-pg-tools.ts PGPASSWORD)
import { reportError, startSentry, stopSentry } from "../src/sentry.ts"

export async function runJob(
  name: string,
  job: () => Promise<void>
): Promise<void> {
  startSentry(
    process.env.SENTRY_DSN || null,
    process.env.SENTRY_ENVIRONMENT || "development"
  )
  try {
    await job()
  } catch (error) {
    console.error(`✖ ${name} 실패 — ${(error as Error).message}`)
    reportError(error)
    process.exitCode = 1
  } finally {
    await stopSentry()
  }
}
