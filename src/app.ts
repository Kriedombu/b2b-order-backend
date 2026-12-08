// HTTP 앱 — Hono(웹 표준 Request · Response). 계약 연산은 /api 아래(src/api.ts — 계약 servers: /api)
// 시험은 서버를 띄우지 않고 app.request(경로, 요청)로 한다(test/)
import { createHash, timingSafeEqual } from "node:crypto"

import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"

import { api } from "./api.ts"
import { loadConfig } from "./config.ts"
import { demoReset } from "./demo-reset.ts"
import { sql } from "./db.ts"
import { sweepOnce } from "./images.ts"
import { logLine } from "./log.ts"
import { rejection } from "./messages.ts"
import { problem, send } from "./reply.ts"
import { reportError } from "./sentry.ts"
import { expireOnce } from "./shop/jobs.ts"
import { kickMail, mailScope } from "./shop/mail.ts"
import {
  CACHE_CONTROL,
  getLocalStore,
  getStore,
  IMAGE_KEY_RE,
} from "./storage.ts"

export const app = new Hono()

/** 어드민 표면의 처리 못 한 오류 글 — 어드민 레포 lib/api/client.ts SERVER_PROBLEM과 같은 글(같은지 보는 검사는 없다 — 어드민 계약 변경 기록 CC-45에 적는다) */
const ADMIN_INTERNAL = {
  title: "일시적인 오류가 발생했습니다",
  detail:
    "서버에서 요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주십시오. 문제가 계속되면 관리자에게 문의해 주십시오.",
}

/** 공유 비밀을 싣는 요청 머리글 — 프론트 서버(같은 출처 연결의 Next)가 백엔드를 부를 때 붙인다(직접 주소 막기) */
export const INTERNAL_HEADER = "x-internal-secret"

const {
  internalSecret,
  internalSecretWeb,
  internalSecretAdmin,
  storage,
  jobSecret,
  reviewMode,
  expireJob,
  imageSweep,
  demoMode,
  demoPassword,
} = loadConfig()
const digest = (v: string) => createHash("sha256").update(v).digest()
/** 같은 길이로 만들어 시간 차 없이 견준다 */
const sameSecret = (got: string, want: string) =>
  timingSafeEqual(digest(got), digest(want))

/** 어드민 표면 — 어드민 서버만 넘기는 경로(어드민 proxy.ts · 사용자 웹 proxy.ts는 /api/admin*을 넘기지 않는다). 라우터와 같은 글(풀린 경로)로 본다 */
const isAdminPath = (path: string) =>
  path === "/api/admin" || path.startsWith("/api/admin/")

/** 예약 작업 주소(/jobs/* — 계약 밖 · 운영용) — 배포처 예약 작업만 부른다 */
const isJobPath = (path: string) => path.startsWith("/jobs/")

/** 이 경로가 받는 비밀 — 예약 작업 주소는 작업 비밀만, 표면별(배포)이면 어드민 · 사용자 웹 비밀, 아니면 하나짜리(로컬 · 검토). 없으면 null(막지 않음) */
const secretFor = (path: string) =>
  isJobPath(path)
    ? jobSecret
    : isAdminPath(path)
      ? (internalSecretAdmin ?? internalSecret)
      : (internalSecretWeb ?? internalSecret)

/** 로컬 이미지(fs 저장소)만 — 브라우저가 <img>로 바로 받는 길. 배포 형태는 fs를 막으므로(src/config.ts) 배포에는 이 길이 없다 */
const localMedia = (path: string) =>
  storage === "fs" && path.startsWith("/media/")

/** 직접 주소 막기 — 공유 비밀이 설정돼 있으면 `/health`(배포처 상태 확인)를 뺀 모든 요청이 그 머리글을 가져와야 한다. 아니면 403 problem+json.
 *  브라우저는 백엔드를 직접 부르지 않는다(같은 출처 연결) — 이 머리글이 없는 요청은 프론트 서버를 거치지 않은 것이다.
 *  표면별 비밀이면 다른 표면의 값도 403이다 — 사용자 웹 비밀로 /api/admin/*, 어드민 비밀로 그 밖(H-8).
 *  예외는 로컬 이미지(/media — fs 저장소일 때만): 이미지는 배포에서 버킷 공개 주소로 받으므로 로컬에서도 브라우저가 바로 받는다 */
app.use("*", async (c, next) => {
  const want = secretFor(c.req.path)
  if (want === null || c.req.path === "/health" || localMedia(c.req.path))
    return next()
  if (sameSecret(c.req.header(INTERNAL_HEADER) ?? "", want)) return next()
  return c.body(
    JSON.stringify({
      type: "https://example.com/problems/direct-access",
      title: "이 주소로는 부를 수 없습니다",
      status: 403,
      code: "DIRECT_ACCESS",
      detail: "이 서비스는 웹 서버를 거친 요청만 받습니다.",
    }),
    403,
    { "content-type": "application/problem+json" }
  )
})

/** 요청이 쌓은 메일은 응답 뒤 바로 보낸다(기다리지 않음 — 트랜잭션이 커밋된 뒤다). 요청 기반 과금이면 응답 뒤 CPU가 줄어 늦을 수 있다 —
 *  놓친 것 · 실패는 예약 작업(입금 기한 작업 끝 — src/shop/jobs.ts expireOnce)이 다시 보낸다 */
app.use("*", async (_c, next) => {
  const scope = { queued: false }
  await mailScope.run(scope, next)
  if (scope.queued) void kickMail(sql)
})

/** 경로에 퍼센트 인코딩이 있으면 없는 주소(404) — 계약 경로에는 인코딩할 글자가 없다. Hono는 경로를 decodeURI로 풀어 라우팅하는데
 *  프론트 Proxy는 날 경로로 허용 목록을 견준다 — 「/api/%61dmin/…」이 사용자 웹 막이를 지나 어드민 연산에 닿았다(W6 재검토 실측). 두 쪽이 같은 글을 보게 여기서 끊는다 */
app.use("*", async (c, next) => {
  if (new URL(c.req.url).pathname.includes("%")) return c.notFound()
  return next()
})

/** 처리하지 못한 오류 —등급 있는 JSON 한 줄(src/log.ts)로 남기고 500. Hono 기본 처리기는 console.error(등급 없는 여러 줄)라 운영 로그의 등급 거르기에 걸리지 않는다 */
app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse()
  logLine(
    "ERROR",
    `요청 실패 ${c.req.method} ${c.req.path} — ${error.stack ?? error.message}`
  )
  reportError(error)
  // problem+json(1.7.0 ServerError · code INTERNAL — D13). 전에는 text/plain이라 두 웹이 「연결이 끊겼어요」로 보였다.
  // DB를 부르지 않는다(DB가 원인일 수 있다) — 글은 고정. 어드민 표면은 어드민 어조(어드민 lib/api/client.ts SERVER_PROBLEM과 같은 글)
  const r = isAdminPath(c.req.path)
    ? ADMIN_INTERNAL
    : rejection("common", "INTERNAL", {
        transferDeadlineDays: 0,
        returnPeriodDays: 0,
      })
  return send(c, problem(500, "INTERNAL", "internal", r.title, r.detail))
})

/** 상태 확인 — 서버가 돌고 DB가 답하는가. 계약 밖(운영용)이다. DB가 답하지 않으면 500 */
app.get("/health", async (c) => {
  await sql`select 1`
  return c.json({ status: "ok", db: "ok" })
})

/** 예약 작업 주소 — 배포처 예약 작업(Cloud Scheduler)이 부른다(계약 밖 · 운영용 · /health와 같은 자리). 요청 기반 과금이면 요청 밖에서 CPU가 거의 멈춰 프로세스 안 타이머를 믿을 수 없다(배포처 조사 — Cloud Run 요청 기반 과금).
 *  이 프로세스가 돌리지 않는 작업만 연다(EXPIRE_JOB=0 · IMAGE_SWEEP=0 — 한 작업은 한 곳에서만 부른다) · 검토 모드는 열지 않는다(시험 약속으로만).
 *  여럿이 불러도 한 번 — 작업마다 권고 잠금(못 잡으면 0). 실패는 위 onError가 ERROR + 오류 추적 + 500 → 예약 작업이 다시 부른다 */
if (jobSecret !== null && !reviewMode) {
  if (!expireJob)
    app.post("/jobs/expire", async (c) =>
      c.json({ canceled: await expireOnce(sql) })
    )
  if (!imageSweep)
    app.post("/jobs/sweep", async (c) =>
      c.json(await sweepOnce(sql, getStore()))
    )
  // 데모 정각 되돌림(계약 밖 · 1.14.0 데모 — src/demo-reset.ts) — 데모 모드에서만 있다. 다른 되돌림이 도는 중이면 건너뜀({ skipped: true })
  if (demoMode)
    app.post("/jobs/demo-reset", async (c) =>
      c.json(
        (await demoReset(sql, getStore(), demoPassword as string)) ?? {
          skipped: true,
        }
      )
    )
}

/** 로컬 이미지 — fs 저장소의 p/<키>/<크기>.jpg(계약 밖 · 운영용 — 배포는 버킷 공개 주소). 키 꼴 · 크기 이름이 아니면 없는 주소 */
if (storage === "fs")
  app.get("/media/p/:key/:file", async (c) => {
    const key = c.req.param("key")
    const file = c.req.param("file")
    const size =
      file === "small.jpg" ? "small" : file === "large.jpg" ? "large" : null
    if (!IMAGE_KEY_RE.test(key) || size === null) return c.notFound()
    const body = await getLocalStore()?.read(key, size)
    if (!body) return c.notFound()
    return c.body(new Uint8Array(body), 200, {
      "content-type": "image/jpeg",
      "cache-control": CACHE_CONTROL,
    })
  })

// 계약 연산 응답은 저장하지 않는다(합본 R04 — 가격 · 주문 · 계정이 사람마다 다르다). 연산이 따로 정한 값은 그대로
app.use("/api/*", async (c, next) => {
  await next()
  if (!c.res.headers.has("cache-control")) c.header("cache-control", "no-store")
})

// 계약 연산 — 사용자 웹 Next가 같은 출처 /api를 여기로 넘긴다(직접 주소 막기는 위 미들웨어가 먼저 본다)
app.route("/api", api)
