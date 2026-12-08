// 계약 1.12.0 가 — 견적 줄 사본(6차 고침 10)
// 품번 · 품명 · 규격 · 포장은 요청 때 사본 — 뒤에 상품을 고치거나 지워도 그대로 · 줄이 빠지지 않는다. 지금 상태(가격 · 알림 · 판매 중지 · 재고)는 지금 상품.
// 시드: 한빛 견적함 fm-0502 · ml-0310 · qt-01 요청됨(bx-0103 · bx-0105) · qt-06 거절(gl-0802)
import assert from "node:assert/strict"
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { beforeEach, test } from "node:test"

import { migrate } from "../db/migrate.ts"
import { H, adminCaller, useShop } from "./shop-helpers.ts"

const { app, call, sql } = await useShop()
const admin = adminCaller(app)

beforeEach(async () => {
  const r = await app.request("/api/admin/review/reset", { method: "POST" })
  assert.equal(r.status, 204)
})

type Line = {
  productId: string
  sku: string
  name: string
  spec: string
  pack: { per: number; unit: string }
}
const glyphs = (lines: Line[]) =>
  lines.map((l) => [
    l.productId,
    l.sku,
    l.name,
    l.spec,
    l.pack.per,
    l.pack.unit,
  ])

const rename = (id: string) => sql`
  update products set sku = sku || '-N', name = '바뀐 품명', spec = '바뀐 규격', pack_per = pack_per + 1, pack_unit = '봉'
  where id = ${id}`

test("요청 뒤 상품을 고쳐도 — 거래처 · 어드민 상세 · 목록이 요청 때 값", async () => {
  const made = await call(H, "POST", "/api/quotes", { memo: null }, "snap-1")
  assert.equal(made.status, 201, made.text)
  const before = glyphs(made.body.lines)
  assert.equal(before[0]![0], "fm-0502")
  await rename("fm-0502")
  await rename("ml-0310")
  const shop = (await call(H, "GET", `/api/quotes/${made.body.id}`)).body
  assert.deepEqual(glyphs(shop.lines), before)
  assert.equal(shop.firstLineName, before[0]![2])
  const list = (await call(H, "GET", "/api/quotes?size=48")).body.items.find(
    (q: { id: string }) => q.id === made.body.id
  )
  assert.equal(list.firstLineName, before[0]![2])
  const staff = (await admin(`/quotes/${made.body.id}`)).body
  assert.deepEqual(glyphs(staff.lines), before)
  assert.equal(staff.firstLineName, before[0]![2])
  const staffList = (await admin("/quotes?size=100")).body.items.find(
    (q: { id: string }) => q.id === made.body.id
  )
  assert.equal(staffList.firstLineName, before[0]![2])
  // 지금 상태는 지금 상품 — 판매 중지로 바꾸면 거래처 알림 unavailable · 어드민 discontinued
  await sql`update products set discontinued = true where id = 'fm-0502'`
  const now = (await call(H, "GET", `/api/quotes/${made.body.id}`)).body
  assert.equal(now.lines[0].notice, "unavailable")
  assert.equal(
    (await admin(`/quotes/${made.body.id}`)).body.lines[0].discontinued,
    true
  )
})

test("다시 요청은 새 요청 — 그 순간의 상품 값(옛 견적의 사본을 물려받지 않음) · 옛 견적은 옛 값", async () => {
  const old = (await call(H, "GET", "/api/quotes/qt-06")).body
  await rename("gl-0802")
  const r = await call(
    H,
    "POST",
    "/api/quotes/qt-06/requote",
    { memo: null },
    "snap-2"
  )
  assert.equal(r.status, 201, r.text)
  assert.equal(r.body.lines[0].name, "바뀐 품명")
  assert.equal(r.body.lines[0].sku, `${old.lines[0].sku}-N`)
  assert.deepEqual(r.body.lines[0].pack, {
    per: old.lines[0].pack.per + 1,
    unit: "봉",
  })
  assert.deepEqual(
    glyphs((await call(H, "GET", "/api/quotes/qt-06")).body.lines),
    glyphs(old.lines)
  )
})

test("상품 줄이 없어도 줄이 남는다 — 거래처 currentPrice null · notice unavailable · 어드민 current null · discontinued · 재고 0", async () => {
  const before = (await call(H, "GET", "/api/quotes/qt-01")).body
  assert.equal(before.lines.length, 2)
  // 상품 지우기 연산은 없다 — 외래 키를 잠깐 풀고 줄이 가리키는 상품을 없는 id로 바꿔 「지워진 상품」을 만든다
  await sql`alter table quote_lines drop constraint quote_lines_product_id_fkey`
  try {
    await sql`update quote_lines set product_id = 'gone-1' where quote_id = 'qt-01' and line_no = 1`
    const shop = (await call(H, "GET", "/api/quotes/qt-01")).body
    assert.equal(shop.lines.length, 2)
    assert.equal(shop.lineCount, 2)
    assert.equal(shop.lines[0].productId, "gone-1")
    assert.equal(shop.lines[0].name, before.lines[0].name)
    assert.equal(shop.lines[0].currentPrice, null)
    assert.equal(shop.lines[0].notice, "unavailable")
    assert.equal(shop.canConvert, false)
    const staff = (await admin("/quotes/qt-01")).body
    assert.equal(staff.lines.length, 2)
    assert.equal(staff.lines[0].name, before.lines[0].name)
    assert.equal(staff.lines[0].current, null)
    assert.equal(staff.lines[0].discontinued, true)
    assert.equal(staff.lines[0].stockQty, 0)
  } finally {
    await sql`update quote_lines set product_id = ${before.lines[0].productId} where quote_id = 'qt-01' and line_no = 1`
    await sql`alter table quote_lines add constraint quote_lines_product_id_fkey foreign key (product_id) references products (id)`
  }
})

test("마이그레이션 0024 — 기존 줄을 지금 상품 값으로 채운다 · 다섯 칸 not null", async () => {
  const file = new URL(
    "../db/migrations/0024_quote_line_snapshot.sql",
    import.meta.url
  )
  const dir = await mkdtemp(path.join(tmpdir(), "snap-mig-"))
  const name = "9912_quote_line_snapshot_again.sql"
  await sql`alter table quote_lines drop constraint quote_lines_pack_per_check,
    drop column sku, drop column name, drop column spec, drop column pack_per, drop column pack_unit`
  try {
    await rename("bx-0103")
    await copyFile(file, path.join(dir, name))
    assert.deepEqual(await migrate(sql, pathToFileURL(dir + path.sep)), [name])
    const [l] = await sql<
      {
        sku: string
        name: string
        spec: string
        pack_per: number
        pack_unit: string
      }[]
    >`select sku, name, spec, pack_per, pack_unit from quote_lines where quote_id = 'qt-01' and product_id = 'bx-0103'`
    const [p] = await sql<
      { sku: string; pack_per: number }[]
    >`select sku, pack_per from products where id = 'bx-0103'`
    assert.deepEqual(
      [l!.sku, l!.name, l!.spec, l!.pack_per, l!.pack_unit],
      [p!.sku, "바뀐 품명", "바뀐 규격", p!.pack_per, "봉"]
    )
    const nullable = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_name = 'quote_lines' and is_nullable = 'YES'
        and column_name in ('sku', 'name', 'spec', 'pack_per', 'pack_unit')`
    assert.deepEqual([...nullable], [])
  } finally {
    await sql`delete from schema_migrations where name = ${name}`
    await rm(dir, { recursive: true, force: true })
    // 실패로 되돌려졌으면 칸을 다시 만든다(다음 시험 파일이 쓴다)
    const [has] = await sql<{ n: number }[]>`
      select count(*)::int as n from information_schema.columns where table_name = 'quote_lines' and column_name = 'sku'`
    if (!has!.n) await sql.unsafe(await readFile(file, "utf8"))
  }
})
