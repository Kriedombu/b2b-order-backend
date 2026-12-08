/* global process, console, performance, PerformanceObserver, setTimeout -- Node 스크립트(.mjs) — 이 레포 eslint 설정은 .ts에만 Node 타입을 준다 */
// 속도 측정(W7 3 — 검수 6-2 · 배포처 판단 재료) — 표본마다 새 브라우저 컨텍스트(새 TLS · 빈 캐시)로 TTFB · LCP · load, curl로 API 한 번. 같은 프로세스의 연결 재사용을 섞지 않는다
// 「쉰 뒤」는 말이 아니라 로그로 증명한다 — 표본 시각 이후의 인스턴스 시작 로그가 있는 서비스를 적는다. 시작 로그가 없는 서비스는 콜드가 아니다
// 재는 때: 콜드는 70 · 80을 만들기 전(예약 작업 · 가동 검사가 깨우므로) · 20분 이상 요청 없이 둔 뒤 --runs 1 · 3회 반복 / 켠 상태는 70 · 80 뒤 60분 지나 임의 간격으로 --runs 5
// LTE: 맥을 휴대폰 핫스팟에 붙여 --label lte로 같은 스크립트(눈대중은 비교가 안 된다)
// 어드민 /login 화면은 백엔드를 부르지 않는다 — 그 숫자에 백엔드 기상이 들어 있지 않다. 틀린 로그인 POST를 따로 잰다(로그인 시도 기록이 남는다)
// 사용: node deploy/speed.mjs <stg|prod> [--runs N] [--label 이름] — 결과는 한 줄씩 JSON(docs/operations/성능.md에 옮긴다)
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const root = path.resolve(import.meta.dirname, "..")
const env = process.argv[2]
if (env !== "stg" && env !== "prod")
  throw new Error(
    "사용: node deploy/speed.mjs <stg|prod> [--runs N] [--label 이름]"
  )
const flag = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? fallback : process.argv[i + 1]
}
const runs = Number(flag("--runs", 1))
const label = flag("--label", "맥")

const local = Object.fromEntries(
  readFileSync(path.join(root, "deploy/local.env"), "utf8")
    .split("\n")
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
)
const project = local.PROJECT_ID
const region = "asia-northeast3"
const gcloud = (...args) =>
  execFileSync("gcloud", [...args, `--project=${project}`], {
    encoding: "utf8",
  }).trim()
const number = gcloud(
  "projects",
  "describe",
  project,
  "--format=value(projectNumber)"
)
const url = (part) => `https://b2b-${env}-${part}-${number}.${region}.run.app`
const WEB = url("web")
const ADMIN = url("admin")

/** 새 연결로 한 번 — 초 단위(curl -w) · 본문은 버린다 */
function curl(u, extra = []) {
  const out = execFileSync(
    "curl",
    [
      "-sS",
      "-o",
      "/dev/null",
      "--max-time",
      "60",
      "-w",
      "%{http_code} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}",
      ...extra,
      u,
    ],
    { encoding: "utf8" }
  ).split(" ")
  const ms = (s) => Math.round(Number(s) * 1000)
  return {
    status: Number(out[0]),
    tls: ms(out[2]),
    ttfb: ms(out[3]),
    total: ms(out[4]),
  }
}

/** 화면 한 번 — 새 컨텍스트 · 탐색 시각 · LCP */
async function page(browser, u) {
  const ctx = await browser.newContext({ locale: "ko-KR" })
  const p = await ctx.newPage()
  await p.addInitScript(() => {
    globalThis.__lcp = 0
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) globalThis.__lcp = e.startTime
    }).observe({ type: "largest-contentful-paint", buffered: true })
  })
  const res = await p.goto(u, { waitUntil: "load", timeout: 60_000 })
  await p.waitForTimeout(500)
  const t = await p.evaluate(() => {
    const n = performance.getEntriesByType("navigation")[0]
    return {
      ttfb: Math.round(n.responseStart),
      load: Math.round(n.loadEventEnd),
      lcp: Math.round(globalThis.__lcp),
    }
  })
  await ctx.close()
  return { status: res?.status() ?? 0, ...t }
}

/** since 이후 인스턴스 시작 로그가 있는 서비스 — 로그는 조금 늦게 들어온다 */
function coldServices(since) {
  const out = {}
  for (const part of ["backend", "web", "admin"]) {
    const filter = `resource.type="cloud_run_revision" AND resource.labels.service_name="b2b-${env}-${part}" AND timestamp>="${since}" AND (textPayload:"Starting new instance" OR textPayload:"Ready in" OR jsonPayload.message:"듣는 중" OR textPayload:"듣는 중")`
    const lines = gcloud(
      "logging",
      "read",
      filter,
      "--limit=1",
      "--format=value(timestamp)"
    )
    out[part] = lines.length > 0
  }
  return out
}

const web = process.env.WEB_REPO ?? path.join(root, "../b2b-order-web")
const pw = await import(
  pathToFileURL(path.join(web, "node_modules/playwright/index.mjs")).href
)
// 상세 주소는 첫 화면을 잰 뒤에 읽는다 — 재기 전에 부르면 콜드 표본이 무효가 된다
const firstProduct = () =>
  JSON.parse(
    execFileSync(
      "curl",
      ["-sS", "--max-time", "60", `${WEB}/api/products?size=1`],
      { encoding: "utf8" }
    )
  ).items?.[0]?.id
const browser = await pw.chromium.launch()
try {
  for (let i = 0; i < runs; i++) {
    const since = new Date().toISOString()
    const started = performance.now()
    const first = await page(browser, `${WEB}/`)
    const detail = firstProduct()
    const sample = {
      label,
      env,
      at: since,
      web: first,
      products: await page(browser, `${WEB}/products`),
      detail: detail ? await page(browser, `${WEB}/products/${detail}`) : null,
      admin: await page(browser, `${ADMIN}/login`),
      api: curl(`${WEB}/api/settings`),
      adminLogin: curl(`${ADMIN}/api/admin/session`, [
        "-X",
        "POST",
        "-H",
        "content-type: application/json",
        "-d",
        JSON.stringify({
          email: "speed-probe@example.invalid",
          password: "x".repeat(10),
        }),
      ]),
      ms: Math.round(performance.now() - started),
    }
    // 로그 인입을 기다렸다가 콜드 여부를 붙인다
    await new Promise((r) => setTimeout(r, 20_000))
    sample.cold = coldServices(since)
    console.log(JSON.stringify(sample))
  }
} finally {
  await browser.close()
}
