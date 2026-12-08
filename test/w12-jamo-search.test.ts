// 계약 1.12.0 마 — 찾기의 한글은 자모로 풀어 부분 비교(6차 고침 16-18 · es-hangul 2.4.0 disassemble)
// 「박ㅅ」(조합 중) · 「밗」(겹받침으로 조합된 상태) · 「ㅂ」 · 「바」가 「박스」를 찾는다. 영문 · 숫자 · 기호 검색 결과는 1.11.0과 같다(옛 SQL · 옛 비교 함수와 대조)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import {
  hasText,
  jamo,
  matches,
  productMatches,
  squash,
} from "../src/search.ts"
import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

const ids = async (user: string | null, q: string, field = "all") =>
  (
    await call(
      user,
      "GET",
      `/api/products?sort=sku&size=48&field=${field}&q=${encodeURIComponent(q)}`
    )
  ).body.items.map((p: { id: string }) => p.id) as string[]

/** 1.11.0의 거래처 상품 찾기(SQL strpos — src/shop/products.ts 옛 줄 그대로) · 손님에게 보이는 것(공개 대상 all · 판매 중) */
async function oldShop(q: string, field = "all") {
  const needle = q.trim().toLowerCase()
  const n = squash(needle)
  const cond =
    field === "all"
      ? sql`(strpos(lower(name), ${needle}) > 0 or strpos(lower(sku), ${needle}) > 0 or strpos(lower(spec), ${needle}) > 0
          or (${n} <> '' and strpos(regexp_replace(lower(name || ' ' || sku || ' ' || spec), '[[:space:]_·-]', '', 'g'), ${n}) > 0))`
      : sql`(strpos(lower(${sql(field)}), ${needle}) > 0
          or (${n} <> '' and strpos(regexp_replace(lower(${sql(field)}), '[[:space:]_·-]', '', 'g'), ${n}) > 0))`
  const rows = await sql<{ id: string }[]>`
    select id from products where not discontinued and audience <> 'selected' and ${cond}`
  return rows.map((r) => r.id)
}
const bySku = async (list: string[]) =>
  (
    await sql<
      { id: string }[]
    >`select id from products where id = any(${list}) order by sku collate "C"`
  ).map((r) => r.id)

/** 1.11.0의 앱 비교(src/search.ts 옛 matches 그대로) */
function oldMatches(query: string, ...texts: string[]) {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const n = squash(q)
  return texts.some(
    (t) => t.toLowerCase().includes(q) || (n !== "" && squash(t).includes(n))
  )
}

const ASCII = [
  "bx",
  "BX-01",
  "bx0103",
  "0103",
  "3",
  "mm",
  "x",
  "-",
  "·",
  "a b",
  "30",
  "BX 01",
  "_",
  "Z9",
]

test("자모 — 실측 값(박스=ㅂㅏㄱㅅㅡ · 밗=ㅂㅏㄱㅅ · 박ㅅ=ㅂㅏㄱㅅ) · 영문 · 숫자는 그대로", () => {
  assert.equal(jamo("박스"), "ㅂㅏㄱㅅㅡ")
  assert.equal(jamo("밗"), "ㅂㅏㄱㅅ")
  assert.equal(jamo("박ㅅ"), "ㅂㅏㄱㅅ")
  assert.equal(jamo("BX-0103 abc"), "BX-0103 abc")
  // 조합형(NFD)으로 온 한글도 같게
  assert.equal(jamo("박스".normalize("NFD")), "ㅂㅏㄱㅅㅡ")
})

test("거래처 상품 — 박ㅅ · 밗 · ㅂ · 바 · 박스가 모두 「박스」 품목을 찾는다(손님 · 거래처)", async () => {
  const want = await bySku(
    (
      await sql<
        { id: string }[]
      >`select id from products where name like '%박스%' and not discontinued and audience <> 'selected'`
    ).map((r) => r.id)
  )
  assert.ok(want.length > 0)
  for (const q of ["박ㅅ", "밗", "박스"]) {
    const got = await ids(null, q)
    for (const id of want) assert.ok(got.includes(id), `${q} → ${id}`)
    // 옛 비교로는 박스만 찾았다
    assert.equal((await oldShop(q)).length > 0, q === "박스", q)
  }
  for (const q of ["ㅂ", "바"])
    for (const id of want)
      assert.ok((await ids(null, q)).includes(id), `${q} → ${id}`)
  const dealer = await ids(H, "박ㅅ")
  assert.ok(dealer.length > 0)
})

test("거래처 상품 — 영문 · 숫자 · 기호 검색은 1.11.0 SQL과 같은 결과(칸마다)", async () => {
  for (const field of ["all", "name", "sku", "spec"])
    for (const q of ASCII)
      assert.deepEqual(
        await ids(null, q, field),
        await bySku(await oldShop(q, field)),
        `${field} · ${q}`
      )
})

test("칸 고르기 — 품번 칸에서 한글 자모는 찾지 않는다 · 품명 칸은 찾는다", async () => {
  assert.deepEqual(await ids(null, "ㅂ", "sku"), [])
  assert.ok((await ids(null, "박ㅅ", "name")).length > 0)
})

test("비교 함수 — 영문 · 숫자는 옛 matches와 같다(시드 글 전부 × 검색어) · 한글은 옛 결과를 포함한다", async () => {
  const texts = [
    ...(
      await sql<
        { t: string }[]
      >`select name as t from products union all select sku from products union all select spec from products
      union all select company_name from accounts union all select number from orders union all select number from quotes`
    ).map((r) => r.t),
  ]
  for (const q of ASCII)
    for (const t of texts) {
      assert.equal(matches(q, t), oldMatches(q, t), `${q} · ${t}`)
      assert.equal(
        hasText(q, t),
        t.toLowerCase().includes(q.trim().toLowerCase()),
        `${q} · ${t}`
      )
      assert.equal(
        productMatches("all", q, { name: t, sku: "", spec: "" }),
        oldMatches(q, t) || t.toLowerCase().includes(q.trim().toLowerCase()),
        `${q} · ${t}`
      )
    }
  for (const q of ["박스", "한빛", "물산", "골판지"])
    for (const t of texts)
      if (oldMatches(q, t)) assert.ok(matches(q, t), `${q} · ${t}`)
})

test("어드민 — 상품 · 거래처 · 견적 · 문의 · 관리자에서 조합 중 글", async () => {
  const products = (await admin("/products?q=" + encodeURIComponent("박ㅅ")))
    .body.items as { name: string; sku: string; spec: string }[]
  assert.ok(
    products.length > 0 &&
      products.every((p) => matches("박ㅅ", p.name, p.sku, p.spec))
  )
  assert.ok(products.some((p) => p.name.includes("박스")))
  const accounts = (await admin("/accounts?q=" + encodeURIComponent("한비")))
    .body.items as { companyName: string }[]
  assert.ok(
    accounts.some((a) => a.companyName.includes("한빛")),
    JSON.stringify(accounts)
  )
  const quotes = (
    await admin("/quotes?size=100&q=" + encodeURIComponent("한비"))
  ).body.items as { companyName: string }[]
  assert.ok(
    quotes.length > 0 && quotes.every((x) => x.companyName.includes("한빛"))
  )
  const [inq] = await sql<
    { subject: string }[]
  >`select subject from inquiries order by id limit 1`
  const part = [...inq!.subject.replace(/\s/g, "")].slice(0, 2).join("")
  const partial = jamo(part).slice(0, -1) // 마지막 자모를 덜 친 상태
  const inquiries = (await admin("/inquiries?q=" + encodeURIComponent(partial)))
    .body.items as { subject: string }[]
  assert.ok(
    inquiries.some((x) => x.subject === inq!.subject),
    `${partial} → ${inq!.subject}`
  )
  const [who] = await sql<
    { name: string }[]
  >`select name from admins order by id limit 1`
  const admins = (
    await admin("/staff?q=" + encodeURIComponent(jamo(who!.name).slice(0, 2)))
  ).body.items as { name: string }[]
  assert.ok(admins.some((x) => x.name === who!.name))
})
