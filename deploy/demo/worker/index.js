/* global console, fetch, setTimeout, Response */
// 데모 Worker — Cron 둘: 매시 정각 되돌림(RESET_CRON) · 5분마다 깨우기(WARM_CRON — 콜드 스타트 방지 · 헬스체크 5분). 백엔드 POST /jobs/demo-reset(계약 밖 · src/app.ts)을 머리글 x-internal-secret = JOB_SECRET으로 부른다
// 되돌림 자체(시드 · 세션 지우기 · 체험 계정 · 사진 지우기)는 백엔드가 한 트랜잭션으로 한다(src/demo-reset.ts) — 여기는 부르기 · 한 번 다시 · 로그만
// 실패하면 던진다 — Cloudflare 대시보드의 Cron 기록에 실패로 남는다(로그는 console). fetch는 없다(404 — 주소로 부를 수 없다)
// env: BACKEND_URL · WEB_URL · ADMIN_URL(wrangler.toml [vars]) · JOB_SECRET(wrangler secret — 비밀)
// 시험: test/demo-worker.test.ts가 Node에서 가짜 fetch로 부른다

/** 다시 부르기 전 기다림 — 함수가 처음 깨어나는 중(콜드 스타트)이거나 DB가 잠깐 늦을 때 한 번 더 */
export const RETRY_MS = 15_000

async function once(env) {
  const res = await fetch(`${env.BACKEND_URL}/jobs/demo-reset`, {
    method: "POST",
    headers: { "x-internal-secret": env.JOB_SECRET },
  })
  const text = await res.text()
  return { ok: res.ok, status: res.status, text: text.slice(0, 200) }
}

/** 되돌림 한 번(실패면 RETRY_MS 뒤 한 번 더) — 결과 본문을 돌려준다. 둘 다 실패면 던진다(비밀은 글에 넣지 않는다) */
export async function resetDemo(env, wait = RETRY_MS) {
  if (!env.BACKEND_URL || !env.JOB_SECRET)
    throw new Error(
      "BACKEND_URL · JOB_SECRET이 없다(wrangler.toml [vars] · wrangler secret put JOB_SECRET)"
    )
  let r = await once(env)
  if (!r.ok && r.status >= 500) {
    console.log(`데모 되돌림 실패 ${r.status} — ${wait}ms 뒤 다시`)
    await new Promise((resolve) => setTimeout(resolve, wait))
    r = await once(env)
  }
  if (!r.ok) throw new Error(`데모 되돌림 실패 ${r.status} ${r.text}`)
  console.log(`데모 되돌림 ${r.status} ${r.text}`)
  return r.text
}

/** wrangler.toml [triggers] crons와 같은 글이어야 한다(Cloudflare가 controller.cron에 그대로 준다) */
export const RESET_CRON = "0 * * * *"
export const WARM_CRON = "*/5 * * * *"

/** 깨울 주소 — 웹 첫 화면(웹 함수 → 백엔드 함수 → DB를 한 번에 거침) · 어드민 로그인(어드민 함수). 백엔드는 웹 첫 화면이 부른다 */
export function warmUrls(env) {
  return [`${env.WEB_URL}/`, `${env.ADMIN_URL}/login`]
}

/** 5분 깨우기 — GET만 · 다시 부르지 않음 · 하나라도 2xx가 아니면 던진다(Cron 기록에 실패로 남음 · 다음 5분에 다시) */
export async function warmDemo(env) {
  if (!env.WEB_URL || !env.ADMIN_URL)
    throw new Error("WEB_URL · ADMIN_URL이 없다(wrangler.toml [vars])")
  const results = await Promise.all(
    warmUrls(env).map(async (url) => {
      try {
        const res = await fetch(url, { method: "GET", redirect: "manual" })
        await res.arrayBuffer()
        return { url, status: res.status }
      } catch {
        return { url, status: 0 }
      }
    })
  )
  const line = results.map((r) => `${r.url} ${r.status}`).join(" · ")
  console.log(`데모 깨우기 ${line}`)
  if (results.some((r) => r.status < 200 || r.status >= 300))
    throw new Error(`데모 깨우기 실패 ${line}`)
  return results
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      controller.cron === WARM_CRON ? warmDemo(env) : resetDemo(env)
    )
  },
  async fetch() {
    return new Response("Not Found", { status: 404 })
  },
}
