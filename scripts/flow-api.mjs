/* global process, console, fetch -- Node 스크립트(.mjs) — 이 레포 eslint 설정은 .ts에만 Node 타입을 준다 */
// 판정 표 API 줄 전부를 백엔드로(W5 A2 · A3 — 개발 도구 · 게이트 아님) — 사용자 웹 레포의 잠긴 표를 그 자리에서 읽어 돈다(복사하지 않는다)
//   줄: 사용자 웹 scripts/check-flow.mjs의 TABLE_ACCOUNT(글을 읽어 평가) + scripts/lib/flow-commerce.mjs commerceRows + scripts/lib/flow-account.mjs accountRows — 표 순서 그대로
//   잼: 줄마다 기대 · 같은 키 다시 보내기 · 응답 ↔ 계약 대조(사용자 웹 scripts/lib/contract-check.mjs) · 거절 코드 덮기
//   안 잼: 화면 절(브라우저 · scripts/flow) — 사용자 웹 check:flow의 몫(판정 #4 — 백엔드 직접 주소에서는 그 레포 세션이 건너뛰게 만든다)
// 사용: 백엔드를 REVIEW_MODE=1로 띄우고 FLOW_BASE=http://127.0.0.1:18081 node scripts/flow-api.mjs [--only=이름조각]
// 사용자 웹 레포는 WEB_ORIGIN(없으면 형제 ../b2b-order-web) — 읽기만 한다
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const root = path.resolve(import.meta.dirname, "..")
const web = process.env.WEB_ORIGIN ?? path.join(root, "../b2b-order-web")
const BASE = (process.env.FLOW_BASE ?? "http://127.0.0.1:18081").replace(
  /\/+$/,
  ""
)
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7)
if (!existsSync(path.join(web, "scripts/check-flow.mjs"))) {
  console.error(`사용자 웹 레포가 없다: ${web}`)
  process.exit(2)
}
const lib = (f) => pathToFileURL(path.join(web, "scripts/lib", f)).href
const { contractChecker } = await import(lib("contract-check.mjs"))
const { commerceRows } = await import(lib("flow-commerce.mjs"))
const { accountRows } = await import(lib("flow-account.mjs"))
const { sessionCookieFor } = await import(lib("login.mjs"))

const CONTRACT = path.join(web, "contract/openapi.yaml")
const failures = []
const fail = (m) => failures.push(m)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const sent = []
const reset = () => {
  sent.length = 0
  return fetch(`${BASE}/api/review/reset`, { method: "POST" }).then(
    (r) => r.status
  )
}
function keyedOps() {
  const ops = []
  let at = null
  let method = null
  for (const line of readFileSync(CONTRACT, "utf8").split("\n")) {
    const p = line.match(/^ {2}(\/\S*):/)
    if (p) at = p[1]
    const m = line.match(/^ {4}(get|post|put|patch|delete):/)
    if (m) method = m[1].toUpperCase()
    if (at && method && line.includes("#/components/parameters/IdempotencyKey"))
      ops.push([
        method,
        new RegExp("^/api" + at.replace(/\{[^}]+\}/g, "[^/]+") + "$"),
      ])
  }
  return ops
}
const KEYED = keyedOps()
let autoKey = 0
const cookies = new Map()
const cookieOf = async (user) => {
  if (!cookies.has(user)) cookies.set(user, await sessionCookieFor(BASE, user))
  return cookies.get(user)
}
const checkContract = contractChecker(CONTRACT)
const contractMisses = new Set()
let contractChecked = 0
async function send(cookie, method, url, body, key) {
  const r = await fetch(BASE + url, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const out = {
    status: r.status,
    type: r.headers.get("content-type") ?? "",
    body: await r.json().catch(() => null),
  }
  const misses = checkContract(method, url, out.status, out.type, out.body)
  if (misses) contractChecked++
  for (const m of misses ?? [])
    contractMisses.add(`${m} (${method} ${url.split("?")[0]})`)
  return out
}
async function api(user, method, url, body, key, raw) {
  const cookie = raw ?? (await cookieOf(user))
  const keyed = KEYED.some(
    ([m, re]) => m === method && re.test(url.split("?")[0])
  )
  const k = key ?? (keyed ? `auto-${++autoKey}` : undefined)
  const r = await send(cookie, method, url, body, k)
  if (keyed) sent.push({ cookie, method, url, body, key: k, first: r })
  return r
}
const all = (list, test, what) =>
  list.every(test) ||
  `${what}이 아닌 줄: ${list
    .filter((x) => !test(x))
    .map((x) => x.id ?? x.sku)
    .join(", ")}`
const ids = (page) => page.items.map((p) => p.id)

function accountTable() {
  const src = readFileSync(path.join(web, "scripts/check-flow.mjs"), "utf8")
  const m = src.match(/\nconst TABLE_ACCOUNT = (\[[\s\S]*?\n\])\n/)
  if (!m) throw new Error("check-flow.mjs에서 TABLE_ACCOUNT를 찾지 못했다")
  // 사진 줄(1.4.0 · 1.5.0)이 쓰는 상수 — 웹 check-flow.mjs와 같게 목 데이터(= 백엔드 시드 바이트 사본)에서 만든다. 전에는 넘기지 않아 사진 줄 10개가 「PHOTOS is not defined」로 실패했다(2026-11-07 실측)
  const products = JSON.parse(
    readFileSync(path.join(web, "lib/mock/fixtures/data.json"), "utf8")
  ).products
  const PHOTOS = Object.fromEntries(products.map((p) => [p.id, p.images]))
  const PHOTO_COVER = Object.fromEntries(products.map((p) => [p.id, p.cover]))
  const names = [
    "PHOTOS",
    "PHOTO_COVER",
    "api",
    "HANBIT",
    "DAWON",
    "PENDING",
    "REJECTED",
    "ON_SALE",
    "same",
    "all",
    "ids",
    "reset",
    "sessionCookieFor",
    "BASE",
  ]
  const values = [
    PHOTOS,
    PHOTO_COVER,
    api,
    "acc-hanbit",
    "acc-dawon",
    "acc-saebom",
    "acc-mirae",
    24,
    same,
    all,
    ids,
    reset,
    sessionCookieFor,
    BASE,
  ]
  return new Function(...names, `return ${m[1]}`)(...values)
}
function contractEnum(name) {
  const lines = readFileSync(CONTRACT, "utf8").split("\n")
  const start = lines.indexOf(`    ${name}:`)
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,4}\S/.test(line)) break
    const m = line.match(/^\s+enum:\s*\[(.*)\]\s*$/)
    if (m) return m[1].split(",").map((v) => v.trim())
  }
  return []
}
const COVER = [
  "ProductRejectionCode",
  "CartRejectionCode",
  "OrderRejectionCode",
  "OrderActionRejectionCode",
  "QuoteRejectionCode",
  "AuthRejectionCode",
  "SignupRejectionCode",
  "WithdrawRejectionCode",
]

const TABLE = [
  ...accountTable(),
  ...commerceRows(api),
  ...accountRows(api, BASE),
]
let ran = 0
if ((await reset()) !== 204) {
  console.error(
    `리셋이 204가 아니다 — ${BASE}가 검토 모드(REVIEW_MODE=1) 백엔드인가`
  )
  process.exit(2)
}
for (const [name, run, want] of TABLE) {
  if (only && !name.includes(only)) continue
  ran++
  try {
    const r = await run()
    const bad = []
    if (r.status !== want.status)
      bad.push(`status ${r.status}(기대 ${want.status})`)
    if (want.code) {
      if (r.body?.code !== want.code)
        bad.push(`code ${r.body?.code}(기대 ${want.code})`)
      if (!r.type.includes("application/problem+json"))
        bad.push(`content-type ${r.type}`)
    }
    if (want.see && r.status === want.status) {
      const v = want.see(r.body)
      if (v !== true) bad.push(String(v))
    }
    if (bad.length) fail(`API ${name}: ${bad.join(" · ")}`)
  } catch (e) {
    fail(`API ${name}: ${e.message.split("\n")[0]}`)
  }
}
// 처음 응답이 5xx면 뺀다 — 서버가 기억하지 않는 답이다(계약 1.9.0 cancelOrder 502 PG_UNAVAILABLE · 사용자 웹 check-flow.mjs UW-21과 같은 규칙)
const replayed = sent.filter((s) => s.first.status < 500)
const again = await Promise.all(
  replayed.map((s) => send(s.cookie, s.method, s.url, s.body, s.key))
)
replayed.forEach((s, i) => {
  const r = again[i]
  if (r.status !== s.first.status || !same(r.body, s.first.body))
    fail(
      `같은 키 다시 보내기 ${s.method} ${s.url}(${s.key}): status ${s.first.status} → ${r.status}${r.status === s.first.status ? ` · 본문 ${JSON.stringify(r.body).slice(0, 160)}` : ""}`
    )
})
if (contractMisses.size)
  fail(
    `응답 ↔ 계약 대조 ${contractMisses.size}건:\n  ${[...contractMisses].join("\n  ")}`
  )
if (!only) {
  const covered = new Set(
    TABLE.flatMap(([, , w]) => [w.code, ...(w.covers ?? [])]).filter(Boolean)
  )
  for (const name of COVER)
    for (const v of contractEnum(name))
      if (!covered.has(v)) fail(`판정 표가 계약 ${name}.${v}을 덮지 않는다`)
}
await reset()
if (failures.length) {
  console.error(
    `API 판정 실패 ${failures.length}건(${BASE} · ${ran}줄)\n- ${failures.join("\n- ")}`
  )
  process.exit(1)
}
console.log(
  `API 판정 통과(${BASE}) — ${ran}줄 · 같은 키 다시 보내기 ${replayed.length}건 · 응답 ↔ 계약 대조 ${contractChecked}건`
)
