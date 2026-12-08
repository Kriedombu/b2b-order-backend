// 상태 확인 게이트 — 실제 포트(OS가 고른 빈 포트)로 서버를 띄워 GET /health가 200 + DB ok인지 본다. 아니면 exit 1
// 개발 DB(.env의 DATABASE_URL)를 쓴다 — pnpm db:up · db:migrate 뒤에(pnpm gate가 그 순서로 부른다)
import { start, stop } from "../src/server.ts"

const { server, url } = await start(0)
let failure = ""
try {
  const res = await fetch(`${url}/health`)
  const text = await res.text()
  let db: unknown
  try {
    db = (JSON.parse(text) as { db?: unknown }).db
  } catch {
    // 본문이 JSON이 아니다(예: 500 기본 문구) — 아래에서 실패로 센다
  }
  if (res.status !== 200 || db !== "ok")
    failure = `GET /health → ${res.status} ${text.slice(0, 200)}`
} catch (error) {
  failure = `GET /health 요청 실패 — ${String(error)}`
} finally {
  await stop(server)
}

if (failure) {
  console.error(`✖ 상태 확인: ${failure}`)
  process.exitCode = 1
} else {
  console.log(`✔ 상태 확인 — GET ${url}/health 200 · DB ok`)
}
