// Vercel 함수 진입(데모 — docs/데모-배포.md) — 함수 하나가 모든 경로를 받는다(vercel.json rewrites → /api/index).
// 진입을 프레임워크 감지(Hono zero-config)에 맡기지 않는다: 후보 파일(src/app.ts · src/server.ts 등)이 여럿일 때 무엇을 고르는지 문서에 없다
//   (vercel.com/docs/frameworks/backend/hono) — vercel.json framework: null(「Other」) + 루트 api/ 파일 하나로 정한다:
//   「Vercel creates a separate function for each supported source file in the root `api/` directory」 ·
//   「Create a shared API entry point in the root `api/` directory using the `fetch` Web Standard export」(vercel.com/docs/functions/runtimes/node-js)
// 하는 일: 오류 추적 시작(src/server.ts가 하던 몫) · 요청을 Hono 앱에. 서버 듣기 · 5분 타이머 · 종료 처리는 없다(함수 — 작업은 예약 작업이 /jobs/*를 부른다)
import { app } from "../src/app.ts"
import { loadConfig } from "../src/config.ts"
import { startSentry } from "../src/sentry.ts"

const { sentryDsn, sentryEnvironment } = loadConfig()
startSentry(sentryDsn, sentryEnvironment)

export default {
  fetch(request: Request): Response | Promise<Response> {
    return app.fetch(request)
  },
}
