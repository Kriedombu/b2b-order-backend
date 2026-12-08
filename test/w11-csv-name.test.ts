// 내려받기 이름 — 6차 고침 24(기간) · 1.12.0 6차 고침 31(만든 한국 시각 · 공급가 양식은 거래처 이름)
// 이름 = 이름-[거래처-][기간-]YYYY-MM-DD-HHmmss.csv · 머리글 filename*=UTF-8''(RFC 5987)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { fileSafe, kstStamp } from "../src/admin/csv.ts"
import { useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

async function cookie() {
  const r = await app.request("/api/admin/review/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com" }),
  })
  return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}
const nameOf = (r: Response) =>
  decodeURIComponent(
    /filename\*=UTF-8''(.+)$/.exec(
      r.headers.get("content-disposition") ?? ""
    )?.[1] ?? ""
  )
const STAMP = String.raw`\d{4}-\d{2}-\d{2}-\d{6}`
/** 이름 끝의 만든 시각이 지금(한국 시각)과 5초 안인가 */
function stampedNow(name: string) {
  const m = /(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})\.csv$/.exec(name)
  assert.ok(m, name)
  const [, y, mo, d, h, mi, s] = m.map(Number)
  const at = Date.UTC(y!, mo! - 1, d!, h!, mi!, s!) - 9 * 3_600_000
  assert.ok(Math.abs(Date.now() - at) < 5_000, `${name} — 지금과 다름`)
}

test("만든 시각 · 파일 이름 글 — 한국 시각 초까지 · 못 쓰는 글자 빼기", () => {
  assert.equal(kstStamp(Date.UTC(2026, 10, 14, 15, 4, 5)), "2026-11-15-000405")
  assert.equal(
    fileSafe('한빛/물산: "A*B"?  <c>|\u0001 ', "acc"),
    "한빛물산 AB c"
  )
  assert.equal(fileSafe("끝 마침표...", "acc"), "끝 마침표")
  assert.equal(fileSafe("가".repeat(50), "acc"), "가".repeat(40))
  assert.equal(fileSafe(' /:*?"<>| ', "acc-x"), "acc-x")
})

test("통계 — 단위 · 실제 기간 뒤에 만든 시각", async () => {
  const r = await app.request(
    "/api/admin/stats/export?unit=day&from=2026-10-15&to=2026-11-14",
    { headers: { cookie: await cookie() } }
  )
  assert.equal(r.status, 200, await r.clone().text())
  const name = nameOf(r)
  assert.match(
    name,
    new RegExp(`^통계-일-2026-10-15_2026-11-14-${STAMP}\\.csv$`)
  )
  stampedNow(name)
  // 머리글 꼴 그대로 — filename(퍼센트 인코딩) · filename*(RFC 5987)
  assert.match(
    r.headers.get("content-disposition") ?? "",
    /^attachment; filename="[^"]+"; filename\*=UTF-8''\S+$/
  )
})

test("감사 기록 — 기간을 보내면 기간 뒤 · 안 보내면 만든 시각만", async () => {
  const post = async (body: object) =>
    app.request("/api/admin/audit/export", {
      method: "POST",
      headers: { cookie: await cookie(), "content-type": "application/json" },
      body: JSON.stringify({ password: "admin1234", ...body }),
    })
  const a = await post({ from: "2026-11-01", to: "2026-11-14" })
  assert.equal(a.status, 200, await a.clone().text())
  assert.match(
    nameOf(a),
    new RegExp(`^감사-기록-2026-11-01_2026-11-14-${STAMP}\\.csv$`)
  )
  const b = await post({})
  assert.equal(b.status, 200)
  assert.match(nameOf(b), new RegExp(`^감사-기록-${STAMP}\\.csv$`))
  stampedNow(nameOf(b))
})

test("주문 · 상품 · 공급가(전체) — 이름-만든 시각", async () => {
  const c = await cookie()
  const orders = await app.request("/api/admin/excel/orders", {
    method: "POST",
    headers: { cookie: c, "content-type": "application/json" },
    body: JSON.stringify({ password: "admin1234" }),
  })
  assert.equal(orders.status, 200, await orders.clone().text())
  assert.match(nameOf(orders), new RegExp(`^주문-${STAMP}\\.csv$`))
  const products = await app.request("/api/admin/excel/products", {
    headers: { cookie: c },
  })
  assert.equal(products.status, 200)
  assert.match(nameOf(products), new RegExp(`^상품-${STAMP}\\.csv$`))
  const prices = await app.request("/api/admin/excel/prices", {
    headers: { cookie: c },
  })
  assert.equal(prices.status, 200)
  assert.match(nameOf(prices), new RegExp(`^공급가-${STAMP}\\.csv$`))
  stampedNow(nameOf(prices))
})

test("상품 내려받기 — 검색어가 이름에(1.13.0 · 못 쓰는 글자 뺌 · 20자 · 빈 검색어는 없음)", async () => {
  const c = await cookie()
  const get = async (q: string) => {
    const r = await app.request(
      `/api/admin/excel/products?q=${encodeURIComponent(q)}`,
      { headers: { cookie: c } }
    )
    assert.equal(r.status, 200, await r.clone().text())
    return nameOf(r)
  }
  assert.match(await get("bd"), new RegExp(`^상품-bd-${STAMP}\\.csv$`))
  assert.match(
    await get('박스/테이프"'),
    new RegExp(`^상품-박스테이프-${STAMP}\\.csv$`)
  )
  assert.match(await get("   "), new RegExp(`^상품-${STAMP}\\.csv$`))
  assert.equal(fileSafe("가".repeat(30), "", 20), "가".repeat(20))
})

test("공급가 양식(accountId) — 거래처 이름(못 쓰는 글자 뺌)", async () => {
  await sql`update accounts set company_name = '한빛/물산: "A*B"?' where id = 'acc-hanbit'`
  const r = await app.request("/api/admin/excel/prices?accountId=acc-hanbit", {
    headers: { cookie: await cookie() },
  })
  assert.equal(r.status, 200, await r.clone().text())
  assert.match(nameOf(r), new RegExp(`^공급가-한빛물산 AB-${STAMP}\\.csv$`))
})
