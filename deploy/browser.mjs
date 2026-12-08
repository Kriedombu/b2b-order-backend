/* global process, console, fetch, document, window, Buffer, URL, crypto, getComputedStyle -- Node 스크립트(.mjs) — 이 레포 eslint 설정은 .ts에만 Node 타입을 준다 */
// 로그인 뒤 브라우저 점검(W7 3 · 브라우저 점검 목록 · 이미지 검토 §5-2 · 5) — 🔴 스테이징 전용. 세 엔진으로 배포 주소를 잰다
// check.mjs는 공개 화면까지(로그인 계정이 없다). 여기는 그 뒤 — 거래처 · 관리자 화면 · 뒤로 · 앞으로 · 새 탭 · 로그아웃 · 세션 끝남 · 사진 올리기 → 버킷 → 사용자 화면 → 지우기 → 정리
// 계정: 배포 DB는 견본 로그인이 잠겨 있고 검토 모드가 없다 → 실행마다 무작위 비밀번호를 여기서 만들어 해시만 일회성 Job으로 넣고, 끝나면(실패해도) 다시 잠근다. 평문은 이 프로세스 밖으로 나가지 않는다
//   거래처 acc-hanbit(시드) · 관리자 U-9001(이 스크립트만 쓰는 임시 줄 — 끝나면 비활성 · 비밀번호 없음). 코드 · 이미지는 바꾸지 않는다
// 사용: node deploy/browser.mjs [--engines chromium,firefox,webkit] [--no-gc] — 필수 줄이 ✖면 exit 1. --no-gc = 지운 사진 정리 Job 확인을 건너뜀(엔진을 나눠 돌릴 때 두 번째부터 — 명령 하나 180초 안 · 사진은 유예 8일 뒤 매일 Job이 지움)
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { hashPassword } from "../src/password.ts"

const root = path.resolve(import.meta.dirname, "..")
const flag = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? fallback : process.argv[i + 1]
}
const engines = flag("--engines", "chromium,firefox,webkit").split(",")
const env = "stg" // 운영에는 임시 계정을 만들지 않는다 — 이 값을 인자로 받지 않는다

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
    stdio: ["ignore", "pipe", "pipe"],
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

const rows = []
let failed = 0
function row(group, name, ok, detail = "") {
  rows.push({ group, name, ok })
  if (!ok) failed++
  console.log(
    `${ok ? "✔" : "✖"} [${group}] ${name}${detail ? ` — ${detail}` : ""}`
  )
}

// ── 일회성 Job — 코드는 --args로 · 값은 해시뿐 ──────────────
function dbOnce(body) {
  const code = `import { sql } from "./src/db.ts"\ntry { ${body} } finally { await sql.end() }`
  gcloud(
    "run",
    "jobs",
    "execute",
    `b2b-${env}-ops`,
    `--region=${region}`,
    "--wait",
    "--quiet",
    `--args=^@@^--input-type=module@@-e@@${code}`
  )
}
const BUYER = { id: "acc-hanbit", email: "hanbit@example.com", name: "한빛" }
const STAFF = { id: "U-9001", email: "browser-check@example.invalid" }
const SHOT = randomBytes(24).toString("base64url")

async function openAccounts() {
  const hash = await hashPassword(SHOT)
  if (!/^scrypt\$[\w$-]+$/.test(hash)) throw new Error("해시 꼴이 다르다")
  dbOnce(`
    const n = await sql\`update accounts set password_hash = \${"${hash}"} where id = \${"${BUYER.id}"} returning id\`
    if (n.length !== 1) throw new Error("거래처 없음")
    await sql\`delete from admin_login_attempts\`
    await sql\`insert into admins (id, name, email, role, status, created_at, password_hash, sample)
      values (\${"${STAFF.id}"}, '브라우저 점검', \${"${STAFF.email}"}, 'super_admin', 'active', now(), \${"${hash}"}, false)
      on conflict (id) do update set status = 'active', password_hash = excluded.password_hash\`
  `)
}
function closeAccounts() {
  dbOnce(`
    await sql\`update accounts set password_hash = 'locked' where id = \${"${BUYER.id}"}\`
    await sql\`delete from sessions where account_id = \${"${BUYER.id}"}\`
    await sql\`update admins set status = 'disabled', password_hash = null where id = \${"${STAFF.id}"}\`
    await sql\`delete from admin_sessions where admin_id = \${"${STAFF.id}"}\`
  `)
}

// ── 화면 공통 감시 ─────────────────────────────────────────
function watch(ctx, problems) {
  ctx.on("page", (page) => {
    page.on("pageerror", (e) =>
      problems.push(`${page.url()} 쪽 오류 ${e.message.slice(0, 100)}`)
    )
    page.on("request", (r) => {
      if (r.url().startsWith("http:"))
        problems.push(`${page.url()} 혼합 콘텐츠 ${r.url().slice(0, 80)}`)
    })
    page.on("response", (r) => {
      if (r.status() >= 500)
        problems.push(`${page.url()} ${r.status()} ${r.url().slice(0, 80)}`)
      if (r.url().includes("/_next/static/") && r.status() !== 200)
        problems.push(`정적 조각 ${r.status()} ${r.url().slice(-50)}`)
    })
  })
}
const cspWatch = () => {
  window.__csp = []
  document.addEventListener("securitypolicyviolation", (e) =>
    window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`)
  )
}
async function visit(page, base, p, problems) {
  const res = await page.goto(base + p, { waitUntil: "load", timeout: 45_000 })
  if (!res || res.status() >= 400)
    problems.push(`${p} HTTP ${res?.status() ?? "없음"}`)
  // 미리 불러오기가 잦아든 뒤 다음 화면으로 — 진행 중인 요청을 끊으면 웹킷이 같은 출처인데도 「access control checks」 오류로 낸다(스크립트가 만든 끊김 · 사람 이동과 구별)
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {})
  await page.waitForTimeout(250)
  for (const v of await page.evaluate(() => window.__csp ?? []))
    problems.push(`${p} CSP ${v}`)
  return res
}
// 칸에 React가 붙었는가(두 프론트 scripts/lib/hydrated.mjs와 같은 뜻) — 사람보다 빠른 스크립트가 붙기 전에 적어 생기는 실패를 다른 줄과 섞지 않는다. 그 실패 자체는 「점검 14」 줄이 따로 잰다
const hydrated = (page, selector) =>
  page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel)
      return el && Object.keys(el).some((k) => k.startsWith("__react"))
    },
    selector,
    { timeout: 30_000 }
  )
// 점검 14 — 화면이 뜨자마자 적은 값이 스크립트가 붙은 뒤에도 남는가. 제출하지 않는다(로그인 시도 기록 없음 · 가짜 값)
async function earlyInput(browser, base, tries = 4) {
  let wiped = 0
  for (let i = 0; i < tries; i++) {
    const c = await browser.newContext()
    const p = await c.newPage()
    await p.goto(`${base}/login`, { waitUntil: "load" })
    const email = p.locator('input[type="email"]').first()
    await email.fill("dummy@example.invalid")
    await hydrated(p, 'input[type="email"]')
    await p.waitForTimeout(800)
    if (!(await email.inputValue())) wiped++
    await c.close()
  }
  return { ok: wiped === 0, detail: `지워짐 ${wiped} / ${tries}회` }
}
const noHScroll = (page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth <=
      document.documentElement.clientWidth
  )
async function step(group, name, fn) {
  try {
    const r = await fn()
    if (r === true || r === undefined) row(group, name, true)
    else if (r === false) row(group, name, false)
    else row(group, name, r.ok, r.detail)
  } catch (e) {
    row(
      group,
      name,
      false,
      String(e.message ?? e)
        .split("\n")[0]
        .slice(0, 160)
    )
  }
}

// ── 거래처 ─────────────────────────────────────────────────
const WEB_SCREENS = [
  "/",
  "/products",
  "/products?category=box",
  "/products/bx-0101",
  "/products/tp-0301",
  "/cart",
  "/checkout",
  "/quote-basket",
  "/my",
  "/my/orders",
  "/my/orders/or-06",
  "/my/quotes",
  "/my/quotes/qt-02",
  "/my/payments",
  "/my/shipping",
  "/my/status",
  "/my/account",
  "/my/tax-info",
  "/my/inquiries",
  "/my/inquiries/new?productId=bx-0101",
  "/my/withdraw",
  "/notices",
  "/notices/nt-01",
  "/faq",
]
async function webLogin(page) {
  await page.goto(`${WEB}/login?next=/my`, { waitUntil: "load" })
  await hydrated(page, 'form[aria-label="로그인"] input[type="email"]')
  const form = page.getByRole("form", { name: "로그인" })
  await form.getByLabel("이메일").fill(BUYER.email)
  await form.locator('input[type="password"]').fill(SHOT)
  await form.getByRole("button", { name: "로그인", exact: true }).click()
  // 정규식으로 쓰면 /login?next=/my에도 맞아 로그인이 끝나기 전에 지나간다 — 경로로 본다
  await page.waitForURL((u) => u.pathname === "/my", { timeout: 30_000 })
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {})
}
async function buyer(browser, name) {
  const g = `${name} 거래처`
  const problems = []
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  })
  await ctx.addInitScript(cspWatch)
  watch(ctx, problems)
  const page = await ctx.newPage()
  try {
    await step(g, "로그인(실제 주소 · Secure 쿠키)", async () => {
      await webLogin(page)
      const c = (await ctx.cookies()).find((x) => x.name === "session")
      return {
        ok: Boolean(c?.secure && c?.httpOnly),
        detail: `secure ${c?.secure} · httpOnly ${c?.httpOnly} · sameSite ${c?.sameSite}`,
      }
    })

    await step(
      g,
      `화면 ${WEB_SCREENS.length}개 — 혼합 · CSP · 쪽 오류 · 5xx · 정적 조각`,
      async () => {
        for (const p of WEB_SCREENS) {
          await visit(page, WEB, p, problems)
          // 로그인이 풀려 로그인 화면을 잰 것이 아닌가
          if (new URL(page.url()).pathname === "/login")
            problems.push(`${p} 로그인 화면으로 감`)
        }
        return {
          ok: problems.length === 0,
          detail: problems.length ? problems.slice(0, 4).join(" | ") : "0건",
        }
      }
    )

    await step(g, "화면이 뜨자마자 적은 값이 남음(점검 14)", () =>
      earlyInput(browser, WEB)
    )

    await step(
      g,
      "개인 화면 HTML을 캐시에 두지 않음(남의 화면이 나오지 않게)",
      async () => {
        const res = await page.goto(`${WEB}/my`, { waitUntil: "load" })
        const cc = res.headers()["cache-control"] ?? ""
        return {
          ok: /no-store|private/.test(cc) && !/public|s-maxage/.test(cc),
          detail: `Cache-Control「${cc}」`,
        }
      }
    )

    await step(g, "정적 조각 — 200 · 1년 immutable", async () => {
      let seen = 0
      let bad = ""
      const on = (r) => {
        if (!r.url().includes("/_next/static/")) return
        seen++
        const cc = r.headers()["cache-control"] ?? ""
        if (r.status() !== 200 || !/immutable/.test(cc))
          bad = `${r.status()} 「${cc}」 ${r.url().slice(-40)}`
      }
      const p2 = await (await browser.newContext()).newPage()
      p2.on("response", on)
      await p2.goto(`${WEB}/`, { waitUntil: "load" })
      await p2.context().close()
      return { ok: seen > 0 && !bad, detail: bad || `${seen}개` }
    })

    await step(
      g,
      "사진 data-photo 분포(실패는 시드 견본 한 칸뿐) — 목록 · 상세 · 장바구니 · 견적함",
      async () => {
        const out = []
        let fail = 0
        for (const p of [
          "/products",
          "/products/bx-0101",
          "/cart",
          "/quote-basket",
        ]) {
          await page.goto(WEB + p, { waitUntil: "load" })
          await page.waitForTimeout(800)
          // 끝까지 내려 늦게 불러오는 그림까지
          await page.evaluate(() =>
            window.scrollTo(0, document.body.scrollHeight)
          )
          await page.waitForTimeout(800)
          const d = await page.evaluate(() => {
            const c = { image: 0, none: 0, failed: 0 }
            document.querySelectorAll("[data-photo]").forEach((e) => {
              c[e.getAttribute("data-photo")]++
            })
            return c
          })
          // ml-0310의 첫 그림은 시드가 일부러 파일 없이 넣었다(「불러오기 실패」 견본 — scripts/db-restore-drill.ts) · 장바구니 · 견적함에 한 줄씩 있다 → 그 한 칸만 허용
          const expected = /cart|quote-basket/.test(p) ? 1 : 0
          if (d.failed !== expected) fail++
          // 시드에 줄이 있는 곳 — 0이면 비로그인 · 빈 화면을 잰 것
          if (/cart|quote-basket/.test(p) && d.image === 0) fail++
          out.push(`${p} 그림 ${d.image} · 없음 ${d.none} · 실패 ${d.failed}`)
        }
        return { ok: fail === 0, detail: out.join(" / ") }
      }
    )

    await step(g, "뒤로 · 앞으로(점검 1) · 새로고침(점검 2)", async () => {
      await page.goto(`${WEB}/products`, { waitUntil: "load" })
      await page.locator('a[href^="/products/"]').first().click()
      await page.waitForURL(/\/products\/[^/?]+/)
      await page.goBack()
      await page.waitForURL(/\/products(\?|$)/)
      await page.locator('a[href^="/products/"]').first().waitFor()
      await page.goForward()
      await page.waitForURL(/\/products\/[^/?]+/)
      await page.getByRole("heading").first().waitFor()
      await page.waitForLoadState("networkidle").catch(() => {})
      await page.reload({ waitUntil: "load" })
      await page.locator("h1").first().waitFor()
    })

    await step(g, "새 탭으로 열기(점검 4 — 원래 탭은 그대로)", async () => {
      await page.goto(`${WEB}/products`, { waitUntil: "load" })
      const before = page.url()
      const [tab] = await Promise.all([
        ctx.waitForEvent("page", { timeout: 15_000 }),
        page
          .locator('a[href^="/products/"]')
          .first()
          .click({ modifiers: ["Meta"] }),
      ])
      await tab.waitForURL(/\/products\/[^/?]+/, { timeout: 30_000 })
      const after = new URL(tab.url()).pathname
      await tab.close()
      return {
        ok: page.url() === before,
        detail: `새 탭 ${after} · ${page.url() === before ? "원래 탭 그대로" : "원래 탭 옮겨 감"}`,
      }
    })

    await step(g, "좁은 폭 320 — 가로 스크롤 없음(점검 12)", async () => {
      const wide = []
      await page.setViewportSize({ width: 320, height: 700 })
      for (const p of [
        "/",
        "/products",
        "/products/bx-0101",
        "/cart",
        "/my/orders",
      ]) {
        await page.goto(WEB + p, { waitUntil: "load" })
        if (!(await noHScroll(page))) wide.push(p)
      }
      await page.setViewportSize({ width: 1280, height: 800 })
      return { ok: wide.length === 0, detail: wide.join(" · ") || "0곳" }
    })

    await step(g, "입력 칸 글자 16px 이상(점검 16 — 아이폰 확대)", async () => {
      await page.setViewportSize({ width: 390, height: 800 })
      await page.goto(`${WEB}/my/account`, { waitUntil: "load" })
      const small = await page.evaluate(() =>
        [...document.querySelectorAll("input,textarea,select")]
          .filter(
            (e) =>
              e.offsetParent && parseFloat(getComputedStyle(e).fontSize) < 16
          )
          .map((e) => e.name || e.type)
      )
      await page.setViewportSize({ width: 1280, height: 800 })
      return { ok: small.length === 0, detail: small.join(" · ") || "0칸" }
    })

    if (name === "chromium")
      await step(
        g,
        "옛 조각이 없어도 화면 이동이 멈추지 않음(모의 — 조각 요청 404 · 실제 새 판 배포 중 탭은 다음 배포 때)",
        async () => {
          const p3 = await ctx.newPage()
          await p3.goto(`${WEB}/products`, { waitUntil: "load" })
          await p3.waitForTimeout(1500)
          const miss = []
          await p3.route("**/_next/static/chunks/**", (r) => {
            miss.push(r.request().url())
            return r.fulfill({ status: 404, body: "" })
          })
          await p3.evaluate(() => {
            window.__keep = 1
          })
          await p3.locator('a[href^="/notices"]').first().click()
          await p3.waitForURL(/\/notices/, { timeout: 15_000 })
          await p3.waitForLoadState("load")
          await p3.unroute("**/_next/static/chunks/**")
          const shown = await p3.locator("h1").first().isVisible()
          const hard = await p3.evaluate(() => window.__keep !== 1)
          await p3.close()
          return {
            ok: shown,
            detail: `막은 조각 ${miss.length} · ${hard ? "전체 새로 불러옴" : "클라이언트 이동"}`,
          }
        }
      )

    await step(
      g,
      "다른 탭에서 로그아웃 → 이 탭은 다음 이동에서 로그인 안내",
      async () => {
        const other = await ctx.newPage()
        await other.goto(`${WEB}/my/orders`, { waitUntil: "load" })
        // 다른 탭(page)에서 로그아웃 — 화면과 같은 요청(같은 출처 fetch)
        const status = await page.evaluate(async () => {
          const r = await fetch("/api/auth/logout", {
            method: "POST",
            headers: { "Idempotency-Key": crypto.randomUUID() },
          })
          return r.status
        })
        // 좁은 폭용 목록이 숨어 함께 있다 — 보이는 링크로
        await other.locator('a[href^="/my/orders/"]:visible').first().click()
        // 마이페이지는 넘기지 않고 그 자리에서 로그인 안내(합니다체 — 웹 6차 ②)를 그린다(components/my/guard.tsx) — 안내가 뜨고 주문 상세가 나오지 않으면 맞다
        const gate = other.getByText(/로그인하면 .+ 볼 수 있습니다/).first()
        await gate.waitFor({ timeout: 15_000 })
        const where = new URL(other.url()).pathname
        await other.close()
        return {
          ok: status === 204,
          detail: `로그아웃 ${status} · 이 탭 ${where}에 로그인 안내`,
        }
      }
    )

    await step(
      g,
      "로그아웃(메뉴) 뒤 뒤로 가기 — 개인 화면이 다시 보이지 않음",
      async () => {
        await webLogin(page)
        await page.goto(`${WEB}/my/orders`, { waitUntil: "load" })
        // 양성 대조 — 로그아웃 전에는 계정 이름 · 주문 링크가 보인다(「없음」이 빈 화면을 잰 것이 아니게)
        const trigger = page.locator("[data-slot=account-trigger]").first()
        const label = await trigger.getAttribute("aria-label")
        const orders = page.locator('a[href^="/my/orders/"]')
        const before = await orders.count()
        if (label === "계정 메뉴" || before === 0)
          return {
            ok: false,
            detail: `로그아웃 전 대조 실패 — 「${label}」 · 주문 ${before}`,
          }
        await trigger.click()
        await page.getByRole("menuitem", { name: "로그아웃" }).click()
        await page.waitForURL((u) => !u.pathname.startsWith("/my"), {
          timeout: 15_000,
        })
        await page.waitForTimeout(800)
        await page.goBack().catch(() => {})
        await page.waitForTimeout(2000)
        const here = new URL(page.url())
        const after = await orders.count()
        const labelAfter = await page
          .locator("[data-slot=account-trigger]")
          .first()
          .getAttribute("aria-label")
          .catch(() => null)
        return {
          ok: after === 0 && labelAfter !== label,
          detail: `뒤로 간 곳 ${here.pathname}${here.search} · 주문 링크 ${before} → ${after} · 계정 표시 「${labelAfter}」`,
        }
      }
    )
  } finally {
    await ctx.close()
  }
}

// ── 관리자 · 사진 ──────────────────────────────────────────
const ADMIN_SCREENS = [
  "/",
  "/accounts",
  "/accounts/acc-hanbit",
  "/signups",
  "/stats",
  "/config",
  "/excel",
  "/inquiries",
  "/inquiries/iq-01",
  "/notices",
  "/notices/new",
  "/notices/nt-01",
  "/faqs",
  "/banners",
  "/quotes",
  "/quotes/qt-01",
  "/orders",
  "/orders/or-05",
  "/payments",
  "/grades",
  "/products",
  "/products/bx-0101",
  "/products/new",
  "/categories",
  "/admins",
  "/audit",
  "/me",
]
const PHOTO = readFileSync(
  path.join(
    root,
    "../b2b-order-admin/public/mock-images/p/i_5i2rzvswxcspsmljeqnws7527t/large.jpg"
  )
)
const PHOTO_PRODUCT = "bx-0105"
const uploaded = []
async function adminLogin(page) {
  await page.goto(`${ADMIN}/login`, { waitUntil: "load" })
  await hydrated(page, 'input[type="email"]')
  await page.locator('input[type="email"]').fill(STAFF.email)
  await page.locator('input[type="password"]').fill(SHOT)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), {
    timeout: 30_000,
  })
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {})
}
async function staff(browser, name) {
  const g = `${name} 관리자`
  const problems = []
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  })
  await ctx.addInitScript(cspWatch)
  watch(ctx, problems)
  const page = await ctx.newPage()
  try {
    await step(g, "로그인(실제 주소 · Secure 쿠키)", async () => {
      await adminLogin(page)
      const c = (await ctx.cookies()).find((x) => x.name === "admin_session")
      return {
        ok: Boolean(c?.secure && c?.httpOnly),
        detail: `secure ${c?.secure} · httpOnly ${c?.httpOnly} · sameSite ${c?.sameSite}`,
      }
    })

    await step(
      g,
      `화면 ${ADMIN_SCREENS.length}개 — 혼합 · CSP · 쪽 오류 · 5xx · 정적 조각`,
      async () => {
        for (const p of ADMIN_SCREENS) {
          await visit(page, ADMIN, p, problems)
          if (new URL(page.url()).pathname === "/login")
            problems.push(`${p} 로그인 화면으로 감`)
        }
        return {
          ok: problems.length === 0,
          detail: problems.length ? problems.slice(0, 4).join(" | ") : "0건",
        }
      }
    )

    await step(g, "화면이 뜨자마자 적은 값이 남음(점검 14)", () =>
      earlyInput(browser, ADMIN)
    )

    await step(
      g,
      "사진 올리기 → 버킷 → 사용자 화면에 보임 → 지우기(§5-2 · 대조표 6-3)",
      async () => {
        await page.goto(`${ADMIN}/products/${PHOTO_PRODUCT}`, {
          waitUntil: "load",
        })
        const region = page.getByRole("region", { name: "이미지" })
        await region.getByText("이미지가 없습니다").waitFor({ timeout: 15_000 })
        const up = page.waitForResponse(
          (r) => /\/images/.test(r.url()) && r.request().method() === "POST",
          { timeout: 45_000 }
        )
        await page.locator('[data-photo-input="add"]').setInputFiles({
          name: "시험.jpg",
          mimeType: "image/jpeg",
          buffer: PHOTO,
        })
        const res = await up
        const status = res.status()
        await region
          .getByRole("button", { name: "이미지 1 삭제" })
          .waitFor({ timeout: 20_000 })

        // 로그인 없는 사용자 화면에서 보이는가 — 저장 뒤 바로 읽기
        const guest = await browser.newContext()
        const gp = await guest.newPage()
        await gp.goto(`${WEB}/products/${PHOTO_PRODUCT}`, { waitUntil: "load" })
        const img = gp
          .locator(
            '[data-slot=product-gallery] [data-photo="image"] img, [data-slot=product-gallery] img[data-photo="image"]'
          )
          .first()
        await img.waitFor({ timeout: 15_000 })
        const src = await img.getAttribute("src")
        await guest.close()
        const head = await fetch(src, { method: "HEAD" })
        const cc = head.headers.get("cache-control") ?? ""
        uploaded.push(src)

        await region.getByRole("button", { name: "이미지 1 삭제" }).click()
        const dialog = page.locator('[role="alertdialog"]:not(.toast-region *)')
        await dialog.getByRole("button", { name: /삭제/ }).click()
        await region.getByText("이미지가 없습니다").waitFor({ timeout: 20_000 })
        return {
          ok:
            status < 300 &&
            src.startsWith(
              `https://storage.googleapis.com/${project}-b2b-${env}-images/`
            ) &&
            head.status === 200 &&
            /immutable/.test(cc),
          detail: `올리기 HTTP ${status} · 버킷 HEAD ${head.status} · ${cc}`,
        }
      }
    )

    await step(
      g,
      "로그아웃(메뉴) 뒤 뒤로 가기 — 관리자 화면이 다시 보이지 않음",
      async () => {
        // 앞 단계(사진 지우기)가 남긴 화면 이동과 겹치면 웹킷이 goto를 끊는다(2026-11-09 실측 2/3) — 앞 이동이 끝나기를 기다렸다 한 번 더.
        // 파이어폭스는 같은 일을 NS_BINDING_ABORTED로 쓴다(2026-11-13 스테이징 3/3 — 어드민 확인 창 닫힘 고침 뒤)
        await page
          .goto(`${ADMIN}/orders`, { waitUntil: "load" })
          .catch(async (error) => {
            if (
              !/interrupted by another navigation|NS_BINDING_ABORTED/.test(
                String(error)
              )
            )
              throw error
            await page.waitForLoadState("load")
            await page.goto(`${ADMIN}/orders`, { waitUntil: "load" })
          })
        await page
          .getByRole("button", { name: /사용자 메뉴/ })
          .first()
          .click()
        await page.getByRole("menuitem", { name: "로그아웃" }).click()
        await page.waitForURL(/\/login/, { timeout: 15_000 })
        await page.waitForTimeout(500)
        await page.goBack().catch(() => {})
        await page.waitForTimeout(1500)
        const here = new URL(page.url())
        const body = await page.locator("body").innerText()
        const leaked = /브라우저 점검/.test(body)
        return {
          ok: !leaked && here.pathname === "/login",
          detail: `뒤로 간 곳 ${here.pathname}${here.search} · 관리자 이름 ${leaked ? "보임" : "없음"}`,
        }
      }
    )

    await step(g, "세션 끝남 → 로그인으로(점검 9)", async () => {
      await adminLogin(page)
      await page.goto(`${ADMIN}/orders`, { waitUntil: "load" })
      await ctx.clearCookies()
      await page.goto(`${ADMIN}/accounts`, { waitUntil: "load" })
      await page.waitForURL(/\/login/, { timeout: 15_000 })
    })
  } finally {
    await ctx.close()
  }
}

// ── 돌리기 ─────────────────────────────────────────────────
const web = process.env.WEB_REPO ?? path.join(root, "../b2b-order-web")
const pw = await import(
  pathToFileURL(path.join(web, "node_modules/playwright/index.mjs")).href
)

console.log(`▶ 임시 계정 열기(스테이징) — 평문은 이 프로세스 안에만`)
await openAccounts()
try {
  for (const name of engines) {
    const b = await pw[name].launch()
    try {
      await buyer(b, name)
      await staff(b, name)
    } finally {
      await b.close()
    }
  }
} finally {
  console.log("▶ 임시 계정 잠그기")
  closeAccounts()
}

// 지운 사진이 실제로 버킷에서 사라지는가(§5-2 지우기) — 유예(8일)를 앞당겨 매일 Job을 한 번 돌린다
if (uploaded.length && !process.argv.includes("--no-gc")) {
  console.log(`▶ 지운 사진 ${uploaded.length}장 — 큐 앞당겨 매일 Job`)
  dbOnce(
    `await sql\`update image_delete_queue set due_at = now() - interval '1 minute'\``
  )
  gcloud(
    "run",
    "jobs",
    "execute",
    `b2b-${env}-daily`,
    `--region=${region}`,
    "--wait",
    "--quiet"
  )
  // 판정은 버킷 원본으로 — 공개 주소는 구글 내장 캐시가 max-age(1년)까지 답할 수 있고 무효화가 없다(docs.cloud.google.com/storage/docs/caching 「Cache invalidation | No」 · 2026-11-06 실측 age 79로 200 · 원본 없음)
  const left = []
  let cached = 0
  for (const u of uploaded) {
    const object = u.replace("https://storage.googleapis.com/", "gs://")
    try {
      gcloud("storage", "ls", object)
      left.push(object.slice(-40))
    } catch {
      /* 없음 — 지워졌다 */
    }
    if ((await fetch(u, { method: "HEAD" })).status === 200) cached++
  }
  row(
    "정리",
    "지운 사진이 버킷 원본에서 사라짐(Job 실행 계정 · 실제 인증)",
    left.length === 0,
    `${left.join(" · ") || `${uploaded.length}장 원본 없음`} · 공개 주소가 아직 캐시로 답함 ${cached}장(알려진 한계)`
  )
}

console.log(
  `\n${failed ? "✖" : "✔"} 브라우저 점검(${env}) — 실패 ${failed} · 줄 ${rows.length} · ${Buffer.byteLength(PHOTO)}바이트 사진`
)
process.exitCode = failed ? 1 : 0
