// 어드민 상품 · 분류(M05) — 어드민 레포의 목(lib/mock/catalog.ts)과 같은 판정 · 문구 · 감사 기록
// 상품 고치기는 시험 약속 testStaffSetPrice · testStaffUpdateProduct와 같은 칸을 바꾼다(어드민 화면 정리 §4) — 거래처 화면에 바로(같은 products 표)
// MOQ는 주문 단위의 배수(A6 — 표 제약도 막는다) · 기본가를 바꿔도 이미 들어온 주문(얼린 줄) · 보낸 견적서는 그대로(R22) · 품번은 바꿀 수 없다
// 상품 · 거래처는 지우지 않는다(MA12) · 분류는 상품이 없을 때만(409 CATEGORY_IN_USE) · 그 분류만 고른 거래처가 있으면 409 CATEGORY_ONLY_OFFER
import { fieldProblem, matches, productTexts } from "../search.ts"
import type { Sql } from "postgres"

import { PRODUCT_SEARCH_FIELDS, type Settings } from "../contract-types.ts"
import { remembered } from "../idempotency.ts"
import type { Reply } from "../reply.ts"
import {
  type Db,
  type Product,
  loadAccount,
  loadProducts,
} from "../shop/data.ts"
import { MONEY_MAX, QTY_MAX, offered, stockLevel } from "../shop/rules.ts"
import { type BizState, failure, formatWon, josa } from "./biz.ts"
import {
  type FieldError,
  badRequest,
  invalid,
  keyReused,
  pageOf,
  paging,
  problem,
  record,
} from "./http.ts"
import { type AdminRow, actorOf } from "./platform.ts"

const LONG_NAME =
  "아주긴이름의친환경재생지크라프트택배박스특대형이중골판지보강형시험용상품"
const LONG_SPEC = "1200 × 800 × 650mm · 이중골 AB · 내경 기준"
const SKU_PATTERN = /^[A-Z]{2}-\d{4}$/
const CATEGORY_NAME_MAX = 20
const CATEGORY_ICONS = [
  "box",
  "mailer",
  "tape",
  "cushion",
  "film",
  "label",
  "band",
  "glove",
]

type Cat = { id: string; name: string; icon: string; position: number }
const categories = (db: Db) =>
  db<Cat[]>`select * from categories order by position`

function toProduct(p: Product, cats: Cat[]) {
  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    categoryId: p.categoryId,
    categoryName: cats.find((c) => c.id === p.categoryId)?.name ?? p.categoryId,
    spec: p.spec,
    material: p.material,
    description: p.description,
    pack: { per: p.pack.per, unit: p.pack.unit },
    moq: p.moq,
    step: p.step,
    listPrice: p.listPrice,
    stockQty: p.stockQty,
    lowStock: p.lowStock,
    stockLevel: stockLevel(p),
    isNew: p.isNew,
    isPick: p.isPick,
    returnable: p.returnable,
    discontinued: p.discontinued,
    audience: p.audience,
  }
}

async function detailOf(db: Db, p: Product) {
  const ids = await db<
    { id: string }[]
  >`select id from accounts where status = 'approved'`
  let offeredCount = 0
  let contract = 0
  for (const { id } of ids) {
    const a = (await loadAccount(db, id))!
    if (!offered(a, p)) continue
    offeredCount++
    if (a.contractPrices.has(p.id)) contract++
  }
  return {
    ...toProduct(p, await categories(db)),
    offeredAccountCount: offeredCount,
    contractAccountCount: contract,
    listPriceAffects: offeredCount - contract,
    // 공개 대상 거래처(1.10.0 · 요청서 2 — selected일 때만 줄이 있다)
    audienceAccounts: p.audienceAccounts.length
      ? await db<{ id: string; companyName: string }[]>`
          select id, company_name as "companyName" from accounts
          where id = any(${p.audienceAccounts}) order by company_name`
      : [],
    /** 사진(자리 순 · 계약 1.4.0) · 대표 키(1.5.0) */
    images: p.images,
    cover: p.cover,
  }
}

const notFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "상품을 찾을 수 없습니다",
    `${id} 상품이 없습니다. 주소가 틀렸을 수 있습니다. 목록에서 다시 찾아 주십시오.`
  )

const STOCK_LEVELS = ["in", "low", "out"]
const SORTS = [
  "sku",
  "-sku",
  "name",
  "-name",
  "listPrice",
  "-listPrice",
  "stockQty",
  "-stockQty",
]

export async function listProducts(
  sql: Sql,
  query: {
    q?: string
    field?: string
    category?: string
    stock?: string
    sale?: string
    sort?: string
    page?: number
    size?: number
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, category, stock, sale, sort = "sku" } = query
  const badField = fieldProblem(query.field, PRODUCT_SEARCH_FIELDS)
  if (badField) return badRequest(badField)
  const cats = await categories(sql)
  if (category !== undefined && !cats.some((c) => c.id === category))
    return badRequest(
      `분류(category)는 ${cats.map((c) => c.id).join(" · ")} 가운데 하나입니다.`
    )
  if (stock !== undefined && !STOCK_LEVELS.includes(stock))
    return badRequest("재고(stock)는 in · low · out 가운데 하나입니다.")
  if (sale !== undefined && sale !== "selling" && sale !== "discontinued")
    return badRequest("판매(sale)는 selling · discontinued 가운데 하나입니다.")
  if (!SORTS.includes(sort))
    return badRequest(
      "정렬(sort)은 sku · name · listPrice · stockQty(앞에 -면 내림차순) 가운데 하나입니다."
    )
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 50)
  let rows = (await loadProducts(sql)).map((p) => toProduct(p, cats))
  if (st === "none" || st === "empty") rows = []
  if (st === "many")
    rows = Array.from({ length: 140 }, (_, i) => {
      const qty = (i * 37) % 300
      const low = 30
      const c = cats[i % cats.length]!
      return {
        id: `zz-${String(i + 1).padStart(4, "0")}`,
        audience: "all" as const,
        sku: `ZZ-${String(i + 1).padStart(4, "0")}`,
        name: `견본 상품 ${i + 1}`,
        categoryId: c.id,
        categoryName: c.name,
        spec: `${100 + i}mm`,
        material: "견본",
        description: "",
        pack: { per: 10, unit: "개" },
        moq: 1,
        step: 1,
        listPrice: 1000 + i * 250,
        stockQty: qty,
        lowStock: low,
        stockLevel: (qty <= 0 ? "out" : qty <= low ? "low" : "in") as
          "in" | "low" | "out",
        isNew: i % 9 === 0,
        isPick: i % 11 === 0,
        returnable: i % 13 !== 0,
        discontinued: i % 17 === 0,
      }
    })
  if (st === "long")
    rows = rows.map((r, i) =>
      i % 3 === 0 ? { ...r, name: LONG_NAME, spec: LONG_SPEC } : r
    )
  if (q) rows = rows.filter((r) => matches(q, ...productTexts(query.field, r)))
  if (category) rows = rows.filter((r) => r.categoryId === category)
  if (stock) rows = rows.filter((r) => r.stockLevel === stock)
  if (sale)
    rows = rows.filter((r) => r.discontinued === (sale === "discontinued"))
  const key = sort.replace("-", "") as "sku" | "name" | "listPrice" | "stockQty"
  const dir = sort.startsWith("-") ? -1 : 1
  rows.sort((a, b) => {
    const c =
      key === "listPrice" || key === "stockQty"
        ? a[key] - b[key]
        : a[key].localeCompare(b[key], "ko")
    return c * dir || a.sku.localeCompare(b.sku)
  })
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getProduct(
  sql: Sql,
  id: string,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const [p] = await loadProducts(sql, [id])
  if (!p) return notFound(id)
  const d = await detailOf(sql, p)
  return {
    status: 200,
    body:
      st === "long"
        ? {
            ...d,
            name: LONG_NAME,
            spec: LONG_SPEC,
            description:
              "아주 긴 상품 설명이 화면을 깨지 않는지 보는 글입니다. ".repeat(
                12
              ),
          }
        : d,
  }
}

const FIELDS = [
  "name",
  "categoryId",
  "spec",
  "material",
  "description",
  "pack",
  "moq",
  "step",
  "listPrice",
  "stockQty",
  "lowStock",
  "isNew",
  "isPick",
  "returnable",
  "discontinued",
] as const
type FieldName = (typeof FIELDS)[number]
const LABEL: Record<FieldName, string> = {
  name: "품명",
  categoryId: "분류",
  spec: "규격",
  material: "재질",
  description: "설명",
  pack: "묶음",
  moq: "MOQ",
  step: "주문 단위",
  listPrice: "기본가",
  stockQty: "재고",
  lowStock: "적음 기준",
  isNew: "신상품",
  isPick: "추천",
  returnable: "반품 가능",
  discontinued: "판매 중지",
}
type Next = Partial<{
  name: string
  categoryId: string
  spec: string
  material: string
  description: string
  pack: { per: number; unit: string }
  moq: number
  step: number
  listPrice: number
  stockQty: number
  lowStock: number
  isNew: boolean
  isPick: boolean
  returnable: boolean
  discontinued: boolean
}>

/** 칸 검사 — 만들 때는 필수 칸이 다 있어야 하고, 고칠 때는 보낸 칸만. MOQ · 주문 단위는 바뀐 뒤 값으로 배수를 본다 */
function check(
  d: Partial<Record<FieldName, unknown>>,
  creating: boolean,
  cats: Cat[],
  base?: Product
) {
  const errors: FieldError[] = []
  const next: Next = {}
  const has = (k: FieldName) => creating || d[k] !== undefined
  const text = (
    k: "name" | "spec" | "material" | "description",
    max: number,
    required: boolean
  ) => {
    if (!has(k) && !(creating && !required)) return
    const v = d[k] === undefined && !required ? "" : d[k]
    const t = typeof v === "string" ? v.trim() : null
    if (t === null || (required && !t))
      errors.push({
        field: k,
        message: `${josa(LABEL[k], "을/를")} 입력하십시오.`,
      })
    else if (t.length > max)
      errors.push({
        field: k,
        message: `${josa(LABEL[k], "은/는")} ${max}자까지입니다. 줄여 주십시오.`,
      })
    else next[k] = t
  }
  const int = (
    k: "moq" | "step" | "listPrice" | "stockQty" | "lowStock",
    min: number,
    unit: string
  ) => {
    if (!has(k)) return
    const v = d[k]
    const max = k === "listPrice" ? MONEY_MAX : QTY_MAX
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
      errors.push({
        field: k,
        message: `${josa(LABEL[k], "은/는")} ${min} 이상 ${max.toLocaleString("ko-KR")} 이하 정수(${unit})로 넣어 주십시오.`,
      })
    else next[k] = v
  }
  const bool = (
    k: "isNew" | "isPick" | "returnable" | "discontinued",
    dflt?: boolean
  ) => {
    if (d[k] === undefined) {
      if (creating && dflt !== undefined) next[k] = dflt
      return
    }
    if (typeof d[k] !== "boolean")
      errors.push({
        field: k,
        message: `${josa(LABEL[k], "은/는")} 켜기 · 끄기(true · false)로 보내 주십시오.`,
      })
    else next[k] = d[k] as boolean
  }
  text("name", 100, true)
  text("spec", 60, true)
  text("material", 60, false)
  text("description", 1000, false)
  if (has("categoryId")) {
    if (
      typeof d.categoryId !== "string" ||
      !cats.some((c) => c.id === d.categoryId)
    )
      errors.push({
        field: "categoryId",
        message: "분류를 목록에서 선택하십시오.",
      })
    else next.categoryId = d.categoryId
  }
  if (has("pack")) {
    const p =
      d.pack && typeof d.pack === "object"
        ? (d.pack as { per?: unknown; unit?: unknown })
        : {}
    const unit = typeof p.unit === "string" ? p.unit.trim() : ""
    const perOk =
      typeof p.per === "number" && Number.isInteger(p.per) && p.per >= 1
    if (!perOk)
      errors.push({
        field: "pack.per",
        message: "묶음 낱개 수는 1 이상 정수로 넣어 주십시오.",
      })
    if (!unit || unit.length > 10)
      errors.push({
        field: "pack.unit",
        message: "낱개 이름(개 · 장 · 롤 …)을 10자까지 넣어 주십시오.",
      })
    if (perOk && unit && unit.length <= 10)
      next.pack = { per: p.per as number, unit }
  }
  int("moq", 1, "묶음 수")
  int("step", 1, "묶음 수")
  int("listPrice", 1, "원")
  int("stockQty", 0, "묶음 수")
  int("lowStock", 0, "묶음 수")
  bool("isNew", false)
  bool("isPick", false)
  bool("returnable", true)
  bool("discontinued", creating ? false : undefined)
  const moq = next.moq ?? base?.moq
  const step = next.step ?? base?.step
  if (
    !errors.some((x) => x.field === "moq" || x.field === "step") &&
    moq !== undefined &&
    step !== undefined &&
    moq % step !== 0
  )
    errors.push({
      field: "moq",
      message: `${josa(`MOQ ${moq}`, "은/는")} 주문 단위 ${step}의 배수여야 합니다(예: ${josa(`단위 ${step}`, "이면/면")} MOQ ${step} · ${step * 2} · ${step * 3} …).`,
    })
  return { errors, next }
}

const COLUMN: Record<Exclude<FieldName, "pack">, string> = {
  name: "name",
  categoryId: "category_id",
  spec: "spec",
  material: "material",
  description: "description",
  moq: "moq",
  step: "step",
  listPrice: "list_price",
  stockQty: "stock_qty",
  lowStock: "low_stock",
  isNew: "is_new",
  isPick: "is_pick",
  returnable: "returnable",
  discontinued: "discontinued",
}

/** POST /admin/products — 201 · 400 · 409 SKU_TAKEN · 422 */
const AUDIENCE_MAX = 200

/** 공개 대상(1.10.0 · 요청서 2 · 결정 ③) 판정 — 보낸 칸이 없으면 null(만들 때는 all) · 틀리면 칸 오류 하나.
 *  selected면 거래처 1-200개 · 승인 · 정지된 거래처만. audienceAccountIds만 보내면 selected로 본다 */
async function audienceOf(
  db: Db,
  b: Record<string, unknown>,
  creating: boolean
): Promise<
  | { audience: "all" | "selected"; ids: string[] }
  | null
  | { field: string; message: string }
> {
  const has = b.audience !== undefined || b.audienceAccountIds !== undefined
  if (!has) return creating ? { audience: "all", ids: [] } : null
  const audience =
    b.audience === undefined ? "selected" : (b.audience as unknown)
  if (audience !== "all" && audience !== "selected")
    return {
      field: "audience",
      message:
        "공개 대상은 all(모두) · selected(고른 거래처만) 가운데 하나입니다.",
    }
  if (audience === "all") return { audience, ids: [] }
  const raw = b.audienceAccountIds
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > AUDIENCE_MAX ||
    raw.some((x) => typeof x !== "string")
  )
    return {
      field: "audienceAccountIds",
      message: `공개할 거래처를 1-${AUDIENCE_MAX}곳 선택해 주십시오.`,
    }
  const ids = [...new Set(raw as string[])]
  const ok = await db<{ id: string }[]>`
    select id from accounts where id = any(${ids}) and status in ('approved', 'suspended')`
  if (ok.length !== ids.length)
    return {
      field: "audienceAccountIds",
      message:
        "고른 거래처 가운데 없거나 승인되지 않은 곳이 있습니다. 목록을 새로고침해 다시 선택해 주십시오.",
    }
  return { audience: "selected", ids }
}

/** 공개 대상 쓰기 — 목록 전체를 바꾼다 */
async function writeAudience(
  db: Db,
  id: string,
  a: { audience: "all" | "selected"; ids: string[] }
) {
  await db`update products set audience = ${a.audience} where id = ${id}`
  await db`delete from product_audience where product_id = ${id}`
  if (a.ids.length)
    await db`insert into product_audience ${db(
      a.ids.map((account_id) => ({ product_id: id, account_id }))
    )}`
}

export async function createProduct(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!key)
    return problem(
      400,
      "IDEMPOTENCY_KEY_REQUIRED",
      "요청 키가 없습니다",
      "상품 만들기는 Idempotency-Key 머리글이 있어야 합니다. 화면을 새로 고친 뒤 다시 시도해 주십시오."
    )
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("만들 상품을 JSON 객체로 보내 주십시오.")
  const b = body as Record<string, unknown>
  return remembered(
    sql,
    rules,
    `product:new:${me.id}`,
    key,
    b,
    async (tx) => {
      const cats = await categories(tx)
      const c = check(b, true, cats)
      const aud = await audienceOf(tx, b, true)
      if (aud && "field" in aud) c.errors.push(aud)
      const sku = typeof b.sku === "string" ? b.sku.trim().toUpperCase() : ""
      if (!SKU_PATTERN.test(sku))
        c.errors.unshift({
          field: "sku",
          message:
            "품번은 대문자 둘 · 하이픈 · 숫자 넷으로 넣어 주십시오(예: BX-0101).",
        })
      if (c.errors.length) return invalid(c.errors)
      const taken = () =>
        problem(
          409,
          "SKU_TAKEN",
          "이미 있는 품번입니다",
          `${josa(sku, "은/는")} 이미 등록된 품번입니다. 그 상품을 고치거나 다른 품번을 쓰십시오.`
        )
      const [have] =
        await tx`select 1 from products where sku = ${sku} or id = ${sku.toLowerCase()}`
      if (have) return taken()
      const n = c.next
      try {
        await tx.savepoint(
          (sp) =>
            sp`insert into products ${sp({
              id: sku.toLowerCase(),
              sku,
              name: n.name!,
              category_id: n.categoryId!,
              spec: n.spec!,
              material: n.material ?? "",
              description: n.description ?? "",
              pack_per: n.pack!.per,
              pack_unit: n.pack!.unit,
              moq: n.moq!,
              step: n.step!,
              list_price: n.listPrice!,
              stock_qty: n.stockQty!,
              low_stock: n.lowStock!,
              is_new: n.isNew!,
              is_pick: n.isPick!,
              returnable: n.returnable!,
              discontinued: n.discontinued!,
            })}`
        )
      } catch (error) {
        if ((error as { code?: string }).code === "23505") return taken()
        throw error
      }
      if (aud && !("field" in aud))
        await writeAudience(tx, sku.toLowerCase(), aud)
      await record(
        tx,
        actorOf(me),
        "product.create",
        { type: "product", id: sku.toLowerCase(), label: `${sku} ${n.name!}` },
        `상품을 만듦 — 기본가 ${formatWon(n.listPrice!)} · MOQ ${n.moq!} · 단위 ${n.step!} · 재고 ${n.stockQty!}`
      )
      const [p] = await loadProducts(tx, [sku.toLowerCase()])
      return { status: 201, body: await detailOf(tx, p!) }
    },
    keyReused()
  )
}

/** PATCH /admin/products/{id} — 보낸 칸만. 200 · 400 · 404 · 422 */
export async function updateProduct(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("바꿀 칸을 JSON 객체로 보내 주십시오.")
  const b = body as Record<string, unknown>
  if ("sku" in b)
    return badRequest(
      "품번(sku)은 바꿀 수 없습니다 — 주문 줄 · 엑셀이 품번으로 상품을 맞춥니다. 다른 품번이 필요하면 새 상품을 만드십시오."
    )
  const d = Object.fromEntries(
    FIELDS.filter((k) => b[k] !== undefined).map((k) => [k, b[k]])
  ) as Partial<Record<FieldName, unknown>>
  const audienceSent =
    b.audience !== undefined || b.audienceAccountIds !== undefined
  if (!Object.keys(d).length && !audienceSent)
    return badRequest("바꿀 칸이 없습니다.")
  return remembered(
    sql,
    rules,
    `product:${id}:${me.id}`,
    key,
    d,
    async (tx) => {
      const [p] = await loadProducts(tx, [id], { lock: true })
      if (!p) return notFound(id)
      const cats = await categories(tx)
      const c = check(d, false, cats, p)
      if (c.errors.length) return invalid(c.errors)
      const target = { type: "product", id: p.id, label: `${p.sku} ${p.name}` }
      if (c.next.listPrice !== undefined && c.next.listPrice !== p.listPrice) {
        await record(
          tx,
          actorOf(me),
          "product.price",
          target,
          `기본가 ${formatWon(p.listPrice)} → ${formatWon(c.next.listPrice)}`
        )
        await tx`update products set list_price = ${c.next.listPrice} where id = ${id}`
      }
      const said: string[] = []
      const catName = (cid: string) =>
        cats.find((x) => x.id === cid)?.name ?? cid
      const current: Record<FieldName, unknown> = {
        name: p.name,
        categoryId: p.categoryId,
        spec: p.spec,
        material: p.material,
        description: p.description,
        pack: p.pack,
        moq: p.moq,
        step: p.step,
        listPrice: p.listPrice,
        stockQty: p.stockQty,
        lowStock: p.lowStock,
        isNew: p.isNew,
        isPick: p.isPick,
        returnable: p.returnable,
        discontinued: p.discontinued,
      }
      // 바뀐 칸은 UPDATE 한 번에 — 칸마다 보내면 moq · step을 함께 바꿀 때 중간 행이 check(moq % step = 0)에 걸려 500(D02)
      const set: Record<string, string | number | boolean> = {}
      for (const k of FIELDS) {
        if (k === "listPrice") continue
        const v = c.next[k]
        if (v === undefined) continue
        const before = current[k]
        if (JSON.stringify(before) === JSON.stringify(v)) continue
        const show = (x: unknown) =>
          typeof x === "boolean"
            ? x
              ? "켬"
              : "끔"
            : k === "pack"
              ? `${(x as { per: number }).per}${(x as { unit: string }).unit}`
              : k === "categoryId"
                ? catName(x as string)
                : k === "description"
                  ? "(고침)"
                  : String(x)
        said.push(`${LABEL[k]} ${show(before)} → ${show(v)}`)
        if (k === "pack") {
          set.pack_per = (v as { per: number }).per
          set.pack_unit = (v as { unit: string }).unit
        } else set[COLUMN[k]] = v as string | number | boolean
      }
      if (Object.keys(set).length)
        await tx`update products set ${tx(set)} where id = ${id}`
      // 공개 대상(1.10.0 — 보내면 목록 전체를 바꾼다 · 좁혀도 이미 담은 줄은 「주문 불가」로 남는다 — A30)
      const aud = await audienceOf(tx, b, false)
      if (aud && "field" in aud) return invalid([aud])
      if (aud) {
        await writeAudience(tx, id, aud)
        said.push(
          aud.audience === "all"
            ? "공개 대상 → 모두"
            : `공개 대상 → 고른 거래처 ${aud.ids.length}곳`
        )
      }
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "product.update",
          target,
          said.join(" · ")
        )
      const [after] = await loadProducts(tx, [id])
      return { status: 200, body: await detailOf(tx, after!) }
    },
    keyReused()
  )
}

// ── 분류 ───────────────────────────────────────────────────

async function toCategory(db: Db, c: Cat) {
  const [n] = await db<
    { n: number }[]
  >`select count(*)::int as n from products where category_id = ${c.id}`
  return { id: c.id, name: c.name, icon: c.icon, productCount: n!.n }
}
const catNotFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "분류를 찾을 수 없습니다",
    `${id} 분류가 없습니다. 목록에서 다시 선택하십시오.`
  )

function checkCategory(
  d: { name?: unknown; icon?: unknown; position?: unknown },
  creating: boolean,
  cats: Cat[],
  selfId?: string
) {
  const errors: FieldError[] = []
  const next: { name?: string; icon?: string; position?: number } = {}
  if (creating || d.name !== undefined) {
    const t = typeof d.name === "string" ? d.name.trim() : ""
    if (!t) errors.push({ field: "name", message: "분류 이름을 입력하십시오." })
    else if (t.length > CATEGORY_NAME_MAX)
      errors.push({
        field: "name",
        message: `분류 이름은 ${CATEGORY_NAME_MAX}자까지입니다.`,
      })
    else if (cats.some((c) => c.name === t && c.id !== selfId))
      errors.push({
        field: "name",
        message: `${josa(`「${t}」`, "은/는")} 이미 있는 분류입니다. 다른 이름을 쓰십시오.`,
      })
    else next.name = t
  }
  if (creating || d.icon !== undefined) {
    if (typeof d.icon !== "string" || !CATEGORY_ICONS.includes(d.icon))
      errors.push({ field: "icon", message: "아이콘을 목록에서 선택하십시오." })
    else next.icon = d.icon
  }
  if (d.position !== undefined) {
    const n = cats.length
    if (
      typeof d.position !== "number" ||
      !Number.isInteger(d.position) ||
      d.position < 1 ||
      d.position > n
    )
      errors.push({
        field: "position",
        message: `자리는 1부터 ${n}까지입니다.`,
      })
    else next.position = d.position
  }
  return { errors, next }
}

/** 분류 차례를 다시 매긴다(고유 제약을 피해 음수로 비켰다가) */
async function renumber(db: Db, order: string[]) {
  await db`update categories set position = -position`
  for (const [i, id] of order.entries())
    await db`update categories set position = ${i + 1} where id = ${id}`
}

export async function listCategories(sql: Sql, st: BizState): Promise<Reply> {
  if (st === "error") return failure()
  const rows = []
  for (const c of await categories(sql)) rows.push(await toCategory(sql, c))
  return { status: 200, body: rows }
}

export async function createCategory(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!key)
    return problem(
      400,
      "IDEMPOTENCY_KEY_REQUIRED",
      "요청 키가 없습니다",
      "분류 더하기는 Idempotency-Key 머리글이 있어야 합니다. 화면을 새로 고친 뒤 다시 시도해 주십시오."
    )
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("분류(name · icon)를 JSON 객체로 보내 주십시오.")
  const b = body as Record<string, unknown>
  const d = { name: b.name, icon: b.icon }
  return remembered(
    sql,
    rules,
    `category:new:${me.id}`,
    key,
    d,
    async (tx) => {
      await tx`lock table categories in share row exclusive mode`
      const cats = await categories(tx)
      const c = checkCategory(d, true, cats)
      if (c.errors.length) return invalid(c.errors)
      let n = cats.length + 1
      while (cats.some((x) => x.id === `cat-${n}`)) n++
      const cat = {
        id: `cat-${n}`,
        name: c.next.name!,
        icon: c.next.icon!,
        position: Math.max(0, ...cats.map((x) => x.position)) + 1,
      }
      await tx`insert into categories ${tx(cat)}`
      await record(
        tx,
        actorOf(me),
        "category.create",
        { type: "category", id: cat.id, label: cat.name },
        "분류를 더함"
      )
      return { status: 201, body: await toCategory(tx, cat) }
    },
    keyReused()
  )
}

export async function updateCategory(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "바꿀 칸(name · icon · position)을 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  const d = { name: b.name, icon: b.icon, position: b.position }
  if (d.name === undefined && d.icon === undefined && d.position === undefined)
    return badRequest("바꿀 칸이 없습니다.")
  return remembered(
    sql,
    rules,
    `category:${id}:${me.id}`,
    key,
    d,
    async (tx) => {
      await tx`lock table categories in share row exclusive mode`
      const cats = await categories(tx)
      const cat = cats.find((x) => x.id === id)
      if (!cat) return catNotFound(id)
      const c = checkCategory(d, false, cats, id)
      if (c.errors.length) return invalid(c.errors)
      const said: string[] = []
      let label = cat.name
      if (c.next.name !== undefined && c.next.name !== cat.name) {
        said.push(`이름 「${cat.name}」 → 「${c.next.name}」`)
        label = c.next.name
        await tx`update categories set name = ${c.next.name} where id = ${id}`
      }
      if (c.next.icon !== undefined && c.next.icon !== cat.icon) {
        said.push(`아이콘 ${cat.icon} → ${c.next.icon}`)
        await tx`update categories set icon = ${c.next.icon} where id = ${id}`
      }
      if (c.next.position !== undefined) {
        const order = cats.map((x) => x.id)
        const from = order.indexOf(id) + 1
        if (from !== c.next.position) {
          order.splice(from - 1, 1)
          order.splice(c.next.position - 1, 0, id)
          await renumber(tx, order)
          said.push(`자리 ${from} → ${c.next.position}`)
        }
      }
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "category.update",
          { type: "category", id, label },
          said.join(" · ")
        )
      const after = (await categories(tx)).find((x) => x.id === id)!
      return { status: 200, body: await toCategory(tx, after) }
    },
    keyReused()
  )
}

export async function deleteCategory(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `category-del:${id}:${me.id}`,
    key,
    null,
    async (tx) => {
      await tx`lock table categories in share row exclusive mode`
      const cats = await categories(tx)
      const cat = cats.find((x) => x.id === id)
      if (!cat) return catNotFound(id)
      const [n] = await tx<
        { n: number }[]
      >`select count(*)::int as n from products where category_id = ${id}`
      if (n!.n)
        return problem(
          409,
          "CATEGORY_IN_USE",
          "상품이 있는 분류는 지울 수 없습니다",
          `「${cat.name}」에 상품이 ${n!.n}개 있습니다. 상품의 분류를 먼저 옮긴 뒤 지우십시오(판매를 멈추려면 상품을 판매 중지로).`,
          { count: n!.n }
        )
      const [only] = await tx<{ n: number }[]>`
      select count(*)::int as n from accounts where not offer_all and offer_categories = array[${id}]::text[]`
      if (only!.n)
        return problem(
          409,
          "CATEGORY_ONLY_OFFER",
          "이 분류만 고른 거래처가 있습니다",
          `판매 가능 상품을 「${cat.name}」 하나로 정한 거래처가 ${only!.n}곳 있습니다. 그 거래처의 판매 가능 상품을 먼저 바꾼 뒤 지우십시오.`,
          { count: only!.n }
        )
      await tx`delete from categories where id = ${id}`
      await renumber(
        tx,
        cats.filter((x) => x.id !== id).map((x) => x.id)
      )
      await tx`update accounts set offer_categories = array_remove(offer_categories, ${id}) where not offer_all`
      await record(
        tx,
        actorOf(me),
        "category.delete",
        { type: "category", id, label: cat.name },
        "분류를 지움"
      )
      return { status: 204, body: null }
    },
    keyReused()
  )
}
