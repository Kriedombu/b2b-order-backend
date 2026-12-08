/* global process, console, fetch, URL, Blob, FormData, AbortSignal, performance, TextEncoder, window, document, setTimeout -- Node 스크립트(.mjs) — 이 레포 eslint 설정은 .ts에만 Node 타입을 준다 */
// 배포 확인 구동기(W7 3 — docs/operations/배포.md) — 배포한 한 환경을 밖(이 맥)에서 잰다. 다시 돌려도 같은 방법
// 묶음: ① 연결 대조(gcloud — 표면 비밀 · ingress · 작업 설정 · 대수. 비밀 값은 해시로만 견줌) ② HTTP(직접 주소 막힘 · 프론트 경유 · 표면 섞임 · 보안 머리글 · 첫 요청 지연)
//       ③ 쓰기(--write · 스테이징만 — 업로드 거절 · 가입 쿠키 Secure — 스테이징 DB에 대기 계정 하나가 남는다) ④ 사진 공개 읽기 ⑤ 엔진 셋(크롬 · 파이어폭스 · 웹킷 — 혼합 콘텐츠 · CSP 위반 · 쪽 오류)
// Playwright는 사용자 웹 레포 설치본을 읽어서만 쓴다(WEB_REPO · 기본 ../b2b-order-web — 그 레포는 고치지 않는다)
// 운영에서도 완전한 읽기는 아니다 — 틀린 로그인 줄이 로그인 시도 · 감사 기록에 남는다(실제 계정 없음 · 값 없음)
// 사용: node deploy/check.mjs <stg|prod> [--write] [--no-browser] [--sentry] — 필수 줄이 하나라도 ✖면 exit 1
//   --sentry: 두 프론트에서 브라우저 오류 한 건을 일부러 낸다(받았는지는 사람이 Sentry 화면에서 본다 — 이 구동기는 보내기 요청 상태까지)
// 시드(55) 뒤에 돈다 — 시드 전에는 운영 설정이 없어 설정 · 목록이 500
import { execFileSync } from "node:child_process"
import { createHash, randomInt } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const root = path.resolve(import.meta.dirname, "..")
const env = process.argv[2]
if (env !== "stg" && env !== "prod")
  throw new Error(
    "사용: node deploy/check.mjs <stg|prod> [--write] [--no-browser]"
  )
const write = process.argv.includes("--write")
if (write && env !== "stg")
  throw new Error("--write는 스테이징만(운영 DB에 시험 계정을 남기지 않는다)")
const browser = !process.argv.includes("--no-browser")
const sentry = process.argv.includes("--sentry")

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
const U = { backend: url("backend"), web: url("web"), admin: url("admin") }

const rows = []
let failed = 0
/** 한 줄 — 필수가 ✖면 exit 1 */
function row(group, name, ok, detail, required = true) {
  rows.push({ group, name, ok, detail, required })
  if (!ok && required) failed++
  console.log(
    `${ok ? "✔" : required ? "✖" : "△"} [${group}] ${name} — ${detail}`
  )
}
const ms = (t) => `${Math.round(performance.now() - t)}ms`
async function get(u, init = {}) {
  const t = performance.now()
  const res = await fetch(u, {
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
    ...init,
  })
  const body = await res.text()
  return { status: res.status, headers: res.headers, body, ms: ms(t) }
}

// ── ① 연결 대조 ──────────────────────────────────────────
const svc = (part) =>
  JSON.parse(
    gcloud(
      "run",
      "services",
      "describe",
      `b2b-${env}-${part}`,
      `--region=${region}`,
      "--format=json"
    )
  )
const envOf = (s) => {
  const out = {}
  for (const e of s.spec.template.spec.containers[0].env ?? [])
    out[e.name] =
      e.value ??
      (e.valueFrom?.secretKeyRef
        ? `secret:${e.valueFrom.secretKeyRef.name}`
        : "?")
  return out
}
const hash = (secret) =>
  createHash("sha256")
    .update(
      execFileSync("gcloud", [
        "secrets",
        "versions",
        "access",
        "latest",
        `--secret=${secret}`,
        `--project=${project}`,
      ])
    )
    .digest("hex")
{
  const b = svc("backend")
  const w = svc("web")
  const a = svc("admin")
  const be = envOf(b)
  const ingress = b.metadata.annotations["run.googleapis.com/ingress"]
  row(
    "연결",
    "백엔드 ingress internal(직접 주소 막기 둘째 겹)",
    ingress === "internal",
    ingress
  )
  row(
    "연결",
    "표면 비밀 배선(D4 나)",
    be.INTERNAL_SECRET_WEB === `secret:b2b-${env}-internal-web` &&
      be.INTERNAL_SECRET_ADMIN === `secret:b2b-${env}-internal-admin` &&
      envOf(w).INTERNAL_SECRET === `secret:b2b-${env}-internal-web` &&
      envOf(a).INTERNAL_SECRET === `secret:b2b-${env}-internal-admin` &&
      !("INTERNAL_SECRET" in be),
    `백엔드 WEB=${be.INTERNAL_SECRET_WEB} · ADMIN=${be.INTERNAL_SECRET_ADMIN} · 웹=${envOf(w).INTERNAL_SECRET} · 어드민=${envOf(a).INTERNAL_SECRET}`
  )
  row(
    "연결",
    "표면 비밀 값이 서로 다름(해시)",
    hash(`b2b-${env}-internal-web`) !== hash(`b2b-${env}-internal-admin`),
    "sha256 비교"
  )
  row(
    "연결",
    "작업은 예약 작업으로 · 사진은 버킷",
    be.EXPIRE_JOB === "0" &&
      be.IMAGE_SWEEP === "0" &&
      be.STORAGE === "gcs" &&
      be.JOB_SECRET === `secret:b2b-${env}-job`,
    `EXPIRE_JOB=${be.EXPIRE_JOB} · IMAGE_SWEEP=${be.IMAGE_SWEEP} · STORAGE=${be.STORAGE} · IMAGE_BUCKET=${be.IMAGE_BUCKET}`
  )
  for (const [part, s] of [
    ["backend", b],
    ["web", w],
    ["admin", a],
  ]) {
    const an = s.spec.template.metadata.annotations
    row(
      "연결",
      `${part} 대수(최소 0 · 최대 2)`,
      (an["autoscaling.knative.dev/minScale"] ?? "0") === "0" &&
        an["autoscaling.knative.dev/maxScale"] === "2",
      `min ${an["autoscaling.knative.dev/minScale"] ?? "0"} · max ${an["autoscaling.knative.dev/maxScale"]}`
    )
  }
}

// ── ② HTTP ────────────────────────────────────────────────
{
  for (const p of ["/health", "/api/settings"]) {
    const r = await get(U.backend + p)
    row(
      "막기",
      `밖에서 백엔드 직접 ${p}`,
      // internal ingress의 상태 코드는 문서에 없다(docs.cloud.google.com/run/docs/securing/ingress) — 첫 실측값을 docs/operations/배포.md에 적는다. 5xx는 「막힘」이 아니라 죽은 것일 수 있어 통과시키지 않는다
      r.status === 403 || r.status === 404,
      `HTTP ${r.status}(200이면 뚫림 · 5xx면 서비스 확인)`
    )
  }
  const s = await get(U.web + "/api/settings")
  row(
    "경유",
    "웹 → 백엔드 /api/settings",
    s.status === 200 && s.body.includes("documents"),
    `HTTP ${s.status} · ${s.ms}`
  )
  const wa = await get(U.web + "/api/admin/me")
  row(
    "막기",
    "웹으로 어드민 연산(/api/admin/me)",
    wa.status === 404,
    `HTTP ${wa.status}`
  )
  const login = await get(U.admin + "/api/admin/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: `probe-${Date.now()}@example.invalid`,
      password: "x".repeat(10),
    }),
  })
  row(
    "경유",
    "어드민 → 백엔드(틀린 로그인 401)",
    login.status === 401,
    `HTTP ${login.status} · ${login.ms}`
  )
  // 어드민 proxy는 쿠키가 없으면 먼저 401 — 쿠키가 있어야 표면 판정(404)까지 간다
  const FAKE = { cookie: "admin_session=x" }
  const as = await get(U.admin + "/api/settings", { headers: FAKE })
  row(
    "막기",
    "어드민으로 사용자 연산(/api/settings · 쿠키 있음)",
    as.status === 404,
    `HTTP ${as.status}`
  )
  const an = await get(U.admin + "/api/settings")
  row("막기", "어드민 쿠키 없음 → 401", an.status === 401, `HTTP ${an.status}`)
  const we = await get(U.web + "/api/%61dmin/me")
  row(
    "막기",
    "웹으로 어드민 연산(인코딩 /api/%61dmin/me)",
    we.status === 404,
    `HTTP ${we.status}`
  )
  const wr = await get(U.web + "/api/review/mails")
  row(
    "막기",
    "웹 시험 약속(/api/review/mails)",
    wr.status === 404,
    `HTTP ${wr.status}`
  )
  const ar = await get(U.admin + "/api/admin/review/mails", { headers: FAKE })
  row(
    "막기",
    "어드민 시험 약속(/api/admin/review/mails)",
    ar.status === 404,
    `HTTP ${ar.status}`
  )
  // 견본 계정은 공개 주소에서 로그인되면 안 된다(거래처 — 배포 시드 잠금 · 관리자 — sample)
  const post = (u, body) =>
    get(u, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  const sd = await post(U.web + "/api/auth/login", {
    email: "hanbit@example.com",
    password: "test1234",
  })
  row("막기", "견본 거래처 로그인", sd.status === 401, `HTTP ${sd.status}`)
  const sa = await post(U.admin + "/api/admin/session", {
    email: "admin@example.com",
    password: "admin1234",
  })
  row("막기", "견본 관리자 로그인", sa.status === 401, `HTTP ${sa.status}`)
  // 사진 본문 — 상한을 넘으면 로그인 전에 409(bodyLimit이 signedIn 앞 · 화면은 4MB × 2라 사람은 이 크기를 못 보낸다). Next가 10MB까지만 담고 넘기므로(IR-25) 매달리지 않는지 본다
  for (const mb of [9, 11]) {
    const form = new FormData()
    form.append("small", new Blob([new Uint8Array(mb * 1024 * 1024)]), "s.jpg")
    const t = performance.now()
    let detail
    let good = false
    try {
      const r = await fetch(U.admin + "/api/admin/products/x/images", {
        method: "POST",
        headers: FAKE,
        body: form,
        signal: AbortSignal.timeout(60_000),
      })
      const b = await r.json().catch(() => null)
      good = r.status === 409 && b?.code === "IMAGE_INVALID"
      detail = `HTTP ${r.status} · ${b?.code} · ${ms(t)}`
    } catch (e) {
      detail = `${e.name} · ${ms(t)}(매달림)`
    }
    row("업로드", `사진 본문 ${mb}MB — Next 경유(IR-25)`, good, detail)
  }
  for (const [part, p] of [
    ["web", "/"],
    ["admin", "/login"],
  ]) {
    const r = await get(U[part] + p)
    const h = (n) => r.headers.get(n) ?? ""
    row(
      "머리글",
      `${part} ${p} 보안 머리글`,
      r.status === 200 &&
        /max-age=31536000/.test(h("strict-transport-security")) &&
        h("x-frame-options") === "DENY" &&
        h("x-content-type-options") === "nosniff" &&
        /frame-ancestors 'none'/.test(h("content-security-policy")),
      `HTTP ${r.status} · HSTS「${h("strict-transport-security")}」 · XFO ${h("x-frame-options")}`
    )
    const noindex = /noindex/.test(h("x-robots-tag"))
    row(
      "머리글",
      `${part} 검색 막기(스테이징은 noindex)`,
      env === "stg" ? noindex : true,
      `X-Robots-Tag「${h("x-robots-tag")}」`,
      env === "stg"
    )
  }
}

// ── ③ 쓰기(스테이징) ─────────────────────────────────────
if (write) {
  const up = async (bytes, name, type) => {
    const form = new FormData()
    form.append("file", new Blob([bytes], { type }), name)
    const t = performance.now()
    const r = await fetch(U.web + "/api/uploads", {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(60_000),
    })
    return {
      status: r.status,
      body: await r.json().catch(() => null),
      ms: ms(t),
    }
  }
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const png = (size) => {
    const b = new Uint8Array(size)
    b.set(PNG)
    return b
  }
  const big = await up(png(10 * 1024 * 1024 + 1), "큰.png", "image/png")
  row(
    "업로드",
    "10MB 넘는 등록증(웹 Proxy 20mb · Cloud Run 32MiB 안)",
    big.status === 409,
    `HTTP ${big.status} · ${big.body?.code} · ${big.ms}`
  )
  const pdf = await up(
    new TextEncoder().encode("%PDF-1.7\n"),
    "등록증.pdf",
    "application/pdf"
  )
  row(
    "업로드",
    "PDF 등록증(계약 1.6.0)",
    pdf.status === 409,
    `HTTP ${pdf.status} · ${pdf.body?.code}`
  )
  const ok = await up(png(9 * 1024 * 1024), "등록증.png", "image/png")
  row(
    "업로드",
    "9MB PNG 등록증",
    ok.status === 201,
    `HTTP ${ok.status} · ${ok.ms}`
  )
  // 가입 — 쿠키 Secure(https 기본 주소). 받는 주소는 남겨 둔 도메인(메일을 보내지 않는다)
  const settings = JSON.parse((await get(U.web + "/api/settings")).body)
  const first9 = String(randomInt(100_000_000, 999_999_999))
  const d = first9.split("").map(Number)
  const w = [1, 3, 7, 1, 3, 7, 1, 3, 5]
  const sum =
    d.reduce((a, n, i) => a + n * w[i], 0) + Math.floor((d[8] * 5) / 10)
  const bizNo = first9 + ((10 - (sum % 10)) % 10)
  const email = `deploy-check-${Date.now()}@example.invalid`
  const sign = await fetch(U.web + "/api/signup", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": `deploy-check-${Date.now()}`,
    },
    body: JSON.stringify({
      email,
      password: `pw-${randomInt(1e9)}-check`,
      company: {
        name: "배포확인상사",
        bizNo,
        ceo: "배포확인",
        address: "서울특별시 견본구 견본로 1",
        phone: "02-000-0009",
      },
      manager: { name: "배포확인", phone: "010-0000-0009", email },
      bizCertFileId: ok.body?.id,
      agreements: settings.documents.map((x) => ({
        doc: x.doc,
        version: x.version,
      })),
    }),
  })
  const cookie = sign.headers.get("set-cookie") ?? ""
  row(
    "쿠키",
    "가입 쿠키 Secure · HttpOnly(실제 주소)",
    sign.status === 201 &&
      /;\s*Secure/i.test(cookie) &&
      /HttpOnly/i.test(cookie),
    `HTTP ${sign.status} · 속성 ${cookie
      .split(";")
      .slice(1)
      .map((s) => s.trim().split("=")[0])
      .join(" · ")}`
  )
  // 저장 뒤 바로 읽기(검수 6-3) — 방금 만든 계정을 그 세션으로 곧바로 읽는다
  const me = await fetch(U.web + "/api/me", {
    headers: { cookie: cookie.split(";")[0] },
  })
  const meBody = await me.json().catch(() => null)
  row(
    "읽기",
    "저장 뒤 바로 읽기(가입 → /api/me)",
    me.status === 200 && meBody?.email === email,
    `HTTP ${me.status}`
  )
}

// ── ④ 사진 공개 읽기(이미지 검토 §5-1) ─────────────────────
{
  const list = await get(U.web + "/api/products?size=48")
  let img = null
  try {
    img =
      JSON.parse(list.body).items?.find((p) => p.image)?.image?.small ?? null
  } catch {
    img = null
  }
  if (!img)
    row(
      "사진",
      "공개 사진 주소",
      false,
      `목록 HTTP ${list.status} · 사진 있는 상품 없음(시드 뒤에 다시)`,
      false
    )
  else {
    const r = await fetch(img, { method: "HEAD" })
    row(
      "사진",
      "사진 공개 읽기(https · jpeg · 1년 immutable)",
      img.startsWith("https://storage.googleapis.com/") &&
        r.status === 200 &&
        r.headers.get("content-type") === "image/jpeg" &&
        /immutable/.test(r.headers.get("cache-control") ?? ""),
      `HTTP ${r.status} · ${r.headers.get("content-type")} · ${r.headers.get("cache-control")}`
    )
    const bucket = new URL(img).pathname.split("/")[1]
    const listing = await fetch(`https://storage.googleapis.com/${bucket}`)
    row(
      "사진",
      "버킷 목록은 막힘",
      listing.status === 403,
      `HTTP ${listing.status}`
    )
  }
}

// ── ⑤ 엔진 셋 ───────────────────────────────────────────
if (browser) {
  const web = process.env.WEB_REPO ?? path.join(root, "../b2b-order-web")
  const pw = await import(
    pathToFileURL(path.join(web, "node_modules/playwright/index.mjs")).href
  )
  const pages = [
    ...[
      "/",
      "/products",
      "/notices",
      "/faq",
      "/login",
      "/signup",
      "/terms",
      "/privacy",
      "/password-reset",
    ].map((p) => U.web + p),
    ...["/login", "/invite"].map((p) => U.admin + p),
  ]
  for (const name of ["chromium", "firefox", "webkit"]) {
    const b = await pw[name].launch()
    const problems = []
    try {
      const ctx = await b.newContext()
      await ctx.addInitScript(() => {
        window.__csp = []
        document.addEventListener("securitypolicyviolation", (e) =>
          window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`)
        )
      })
      for (const u of pages) {
        const page = await ctx.newPage()
        page.on("pageerror", (e) =>
          problems.push(`${u} 쪽 오류 ${e.message.slice(0, 80)}`)
        )
        page.on("request", (r) => {
          if (r.url().startsWith("http:"))
            problems.push(`${u} 혼합 콘텐츠 ${r.url()}`)
        })
        page.on("response", (r) => {
          if (r.status() >= 500)
            problems.push(`${u} ${r.status()} ${r.url().slice(0, 80)}`)
        })
        const res = await page.goto(u, { waitUntil: "load", timeout: 30_000 })
        if (!res || res.status() >= 400)
          problems.push(`${u} HTTP ${res?.status()}`)
        await page.waitForTimeout(500)
        for (const v of await page.evaluate(() => window.__csp))
          problems.push(`${u} CSP ${v}`)
        await page.close()
      }
    } finally {
      await b.close()
    }
    row(
      "엔진",
      `${name} 공개 화면 ${pages.length}개 — 혼합 콘텐츠 · CSP · 쪽 오류 · 5xx`,
      problems.length === 0,
      problems.length ? problems.slice(0, 4).join(" | ") : "0건"
    )
  }
}

// ── ⑥ 프론트 오류 추적 한 건(--sentry) — 받았는지는 사람이 Sentry 화면에서 ──
if (sentry) {
  const web = process.env.WEB_REPO ?? path.join(root, "../b2b-order-web")
  const pw = await import(
    pathToFileURL(path.join(web, "node_modules/playwright/index.mjs")).href
  )
  const b = await pw.chromium.launch()
  try {
    for (const [part, p] of [
      ["web", "/"],
      ["admin", "/login"],
    ]) {
      const mark = `Sentry 시험 오류 — ${part} ${env} ${new Date().toISOString()}(무시해도 됨)`
      const page = await b.newPage()
      const sent = []
      page.on("response", (r) => {
        if (/\.sentry\.io\/api\//.test(r.url())) sent.push(r.status())
      })
      await page.goto(U[part] + p, { waitUntil: "load", timeout: 30_000 })
      await page.waitForTimeout(1000)
      await page.evaluate((m) => {
        setTimeout(() => {
          throw new Error(m)
        }, 0)
      }, mark)
      await page.waitForTimeout(4000)
      await page.close()
      row(
        "오류 추적",
        `${part} 브라우저 오류 보냄(「${mark}」으로 찾는다)`,
        sent.includes(200),
        `보내기 응답 ${sent.join(" · ") || "없음"}`
      )
    }
  } finally {
    await b.close()
  }
}

console.log(
  `\n${failed ? "✖" : "✔"} 배포 확인(${env}) — 필수 실패 ${failed} · 줄 ${rows.length}`
)
console.log(`주소: 백엔드 ${U.backend} · 웹 ${U.web} · 어드민 ${U.admin}`)
process.exitCode = failed ? 1 : 0
