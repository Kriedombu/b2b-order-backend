// 오류 추적(Sentry). DSN(SENTRY_DSN)이 있을 때만 켠다 — 없으면 아무것도 보내지 않는다(로컬 · 시험 · 게이트).
// 보내는 것: 처리하지 못한 요청 오류(src/app.ts onError) · 요청 밖의 처리 안 된 오류(Sentry 기본 통합). 성능 추적은 끈다(tracesSampleRate 없음).
// 개인정보 · 비밀은 보내지 않는다 — Sentry 11은 기본값이 사용자 정보 · 쿠키 · 머리글 · 본문 · 질의 값 · 스택 변수를 모두 모은다(옛 sendDefaultPii 대신 dataCollection —
// 설치본 @sentry/core types/datacollection.d.ts). 공유 비밀 머리글(x-internal-secret) · 세션 쿠키가 실리지 않게 모두 끈다. 오류 이름 · 메시지 · 스택(파일 · 줄)만 간다
// 운영 로그 한 줄(src/log.ts)은 그대로 찍는다 — Sentry는 알림 · 모아 보기, 로그는 원본이다
import * as Sentry from "@sentry/node"

let on = false

/** 모으지 않는다 — 오류 자체(이름 · 메시지 · 스택)만 */
const NO_DATA = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
} satisfies NonNullable<Parameters<typeof Sentry.init>[0]>["dataCollection"]

/** 직접 실행할 때 한 번(src/server.ts) — DSN이 없으면 false */
export function startSentry(dsn: string | null, environment: string): boolean {
  if (!dsn || on) return on
  Sentry.init({ dsn, environment, dataCollection: NO_DATA })
  on = true
  return on
}

/** 처리하지 못한 오류 하나를 보낸다(켜져 있을 때만) */
export function reportError(error: unknown): void {
  if (on) Sentry.captureException(error)
}

/** 종료 때 — 아직 못 보낸 것을 보내고 닫는다(최대 2초) */
export async function stopSentry(): Promise<void> {
  if (!on) return
  await Sentry.close(2000)
  on = false
}
