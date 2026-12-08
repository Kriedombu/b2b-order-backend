// 상품 · 분류 · 설정 조회(계약 listProducts · getProduct · listCategories · getSettings) — 사용자 웹 목 lib/mock/service.ts와 같은 판정
// 보는 사람(dealer — 승인된 거래처면 계정, 손님 · 승인 전이면 null)에 따라 보이는 상품 · 가격이 다르다(A1 · A4 · A5)
// 거르기는 DB에서, 가격 · 정렬은 규칙 한 곳(rules.ts priceFor — 장바구니 · 주문과 같은 셈)에서 한다. 정렬 동점은 품번순(목과 같다)
import { productMatches } from "../search.ts"
import type { Sql } from "postgres"

import {
  PRODUCT_SEARCH_FIELDS,
  PRODUCT_SORTS,
  type ProductSort,
  type Settings,
} from "../contract-types.ts"
import { pageSizeCap } from "../clock.ts"
import { rejection } from "../messages.ts"
import { type Reply, common, ok, problem } from "../reply.ts"
import { type Account, type Product, loadProducts } from "./data.ts"
import { priceFor, toSummary, visible } from "./rules.ts"

const TABS = ["new", "pick"] as const
export const MAX_SIZE = 48
/** 쪽 번호 상한(합본 R31 — 끝없는 쪽 번호가 그대로 응답에 실렸다) */
export const PAGE_MAX = 100_000
export const DEFAULT_SIZE = 12

export type ProductQuery = {
  category?: string
  tab?: string
  q?: string
  /** 검색 칸(1.11.0 · 라 — ProductSearchField · 기본 all) */
  field?: string
  inStock?: boolean
  sort?: string
  page?: number
  size?: number
}

export const isInt = (v: unknown, min: number, max = Infinity) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max

/** 목록 쪽(계약 *Page) — 쪽 · 쪽 크기가 틀리면 400. cap(검토 도구 쪽 크기 상한)이 있으면 그보다 작게 답한다(계약 *Page.size — 실제 크기) */
export function paginate<T>(
  rules: Settings,
  rows: T[],
  query: { page?: number; size?: number },
  cap: number | null = null
): Reply {
  const page = query.page ?? 1
  const size = query.size ?? DEFAULT_SIZE
  if (!isInt(page, 1, PAGE_MAX) || !isInt(size, 1, MAX_SIZE))
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-query",
      `페이지(page — 1~${PAGE_MAX}) · 페이지 크기(size — 1~${MAX_SIZE}) 값을 확인해 주십시오.`
    )
  const real = cap ? Math.min(size, cap) : size
  return ok({
    items: rows.slice((page - 1) * real, page * real),
    total: rows.length,
    page,
    size: real,
  })
}

async function categoryIds(sql: Sql): Promise<string[]> {
  const rows = await sql<
    { id: string }[]
  >`select id from categories order by position`
  return rows.map((r) => r.id)
}

export async function listProducts(
  sql: Sql,
  rules: Settings,
  dealer: Account | null,
  query: ProductQuery
): Promise<Reply> {
  const { category, tab, q, inStock } = query
  const field = query.field ?? "all"
  const sort = query.sort ?? "recommended"
  const page = query.page ?? 1
  const size = query.size ?? DEFAULT_SIZE
  const cats = await categoryIds(sql)
  const bad = [
    !(PRODUCT_SORTS as readonly string[]).includes(sort) && "정렬(sort)",
    tab !== undefined &&
      !(TABS as readonly string[]).includes(tab) &&
      "탭(tab)",
    !isInt(page, 1) && "페이지(page)",
    !isInt(size, 1, MAX_SIZE) && `페이지 크기(size — 1~${MAX_SIZE})`,
    q !== undefined && q.length > 50 && "검색어(q — 50자까지)",
    !(PRODUCT_SEARCH_FIELDS as readonly string[]).includes(field) &&
      "검색 칸(field — all · name · sku · spec)",
    category !== undefined && !cats.includes(category) && "카테고리(category)",
  ].filter(Boolean)
  if (bad.length)
    return common(
      rules,
      400,
      "BAD_REQUEST",
      "bad-query",
      `${bad.join(" · ")} 값을 확인해 주십시오.`
    )

  const needle = q?.trim().toLowerCase()
  // 손님 · 승인 전의 가격순은 추천순으로 대신한다 — 순서로 기본가의 상대 크기가 드러나지 않게(사용자 결정 2026-10-24)
  const order: ProductSort =
    !dealer && (sort === "price_asc" || sort === "price_desc")
      ? "recommended"
      : (sort as ProductSort)
  const rows = await sql<{ id: string }[]>`
    select id from products
    where not discontinued
      ${category ? sql`and category_id = ${category}` : sql``}
      ${tab === "new" ? sql`and is_new` : sql``}
      ${tab === "pick" ? sql`and is_pick` : sql``}
      ${inStock ? sql`and stock_qty > 0 and stock_qty >= moq` : sql``}`
  const products = (
    rows.length
      ? await loadProducts(
          sql,
          rows.map((r) => r.id)
        )
      : []
  ).filter(
    // 글 비교는 앱에서(1.12.0 · 마 — 한글 자모 · 전에는 SQL strpos). 검색어가 없을 때도 판매 중 상품 전체를 여기서 거른다
    (p) => visible(dealer, p) && (!needle || productMatches(field, needle, p))
  )
  const priceOf = (p: Product) => priceFor(dealer!, p).packPrice
  products.sort((a, b) => {
    const bySku = a.sku.localeCompare(b.sku)
    switch (order) {
      case "new":
        return Number(b.isNew) - Number(a.isNew) || bySku
      case "price_asc":
        return priceOf(a) - priceOf(b) || bySku
      case "price_desc":
        return priceOf(b) - priceOf(a) || bySku
      case "sku":
        return bySku
      default:
        return (
          Number(b.isPick) - Number(a.isPick) ||
          Number(b.isNew) - Number(a.isNew) ||
          bySku
        )
    }
  })
  return paginate(
    rules,
    products.map((p) => toSummary(dealer, p)),
    { page, size },
    await pageSizeCap(sql)
  )
}

export async function getProduct(
  sql: Sql,
  rules: Settings,
  dealer: Account | null,
  id: string
): Promise<Reply> {
  const [p] = await loadProducts(sql, [id])
  if (!p || !visible(dealer, p)) {
    const code = p ? "PRODUCT_NOT_OFFERED" : "PRODUCT_NOT_FOUND"
    const r = rejection("product", code, rules)
    return problem(404, code, "product-not-found", r.title, r.detail)
  }
  return ok({
    ...toSummary(dealer, p),
    material: p.material,
    description: p.description,
    images: p.images,
    discontinued: p.discontinued,
  })
}

/** 분류마다 보이는 · 판매 중 상품 수(상품이 0인 분류도 나간다) */
export async function listCategories(
  sql: Sql,
  dealer: Account | null
): Promise<Reply> {
  const cats = await sql<{ id: string; name: string; icon: string }[]>`
    select id, name, icon from categories order by position`
  const shown = (await loadProducts(sql)).filter(
    (p) => !p.discontinued && visible(dealer, p)
  )
  return ok(
    cats.map((c) => ({
      id: c.id,
      name: c.name,
      icon: c.icon,
      count: shown.filter((p) => p.categoryId === c.id).length,
    }))
  )
}

/** 노출한 배너만 · 정한 순서(CC-31) — 응답에 visible 칸은 싣지 않는다 */
export async function listBanners(sql: Sql): Promise<Reply> {
  const rows = await sql<
    { id: string; title: string; sub: string | null; href: string }[]
  >`select id, title, sub, href from banners where visible order by position`
  return ok(rows.map(({ id, title, sub, href }) => ({ id, title, sub, href })))
}
