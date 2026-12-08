// 어드민 엑셀(M12 · R37 · 검수 2-7 · MA13 · MA25 · MA27) — CSV만. 어드민 레포의 목(lib/mock/excel.ts)과 같은 판정 · 문구 · 감사 기록
//  - 상품 올리기: 머리 줄은 양식 그대로(이름 · 순서) · 품번으로 맞춤(있으면 고치기 · 없으면 새로) · 빈 칸은 바꾸지 않음 · 새 상품은 필수 칸 모두 ·
//    MOQ는 주문 단위의 배수(A6) · 분류는 이름 · 판매는 「판매」 · 「중지」 · 파일 안 같은 품번 두 번은 뒤 줄이 오류
//  - 미리 보기는 바꾸지 않고 token을 준다(product_uploads 표) → 반영(token) — 오류 줄이 하나라도 있으면 반영하지 않는다 · 미리 보기 뒤 상품이 바뀌었거나 10분이 지나면 409.
//    반영은 products 표를 잠그고 지문을 비교한다 — 비교와 쓰기 사이에 주문이 재고를 바꾸지 못한다(동시성은 DB가)
//  - 내려받기: 목록 연산의 거르기 그대로 · 주문은 개인정보라 최고 관리자만(pii_export — 라우트) + 비밀번호 다시 확인
import { importForbidden } from "./imports.ts"
import { randomBytes } from "node:crypto"

import type { Sql, TransactionSql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { remembered } from "../idempotency.ts"
import type { FileReply, Reply } from "../reply.ts"
import { type Db, type Product, loadProducts } from "../shop/data.ts"
import { MONEY_MAX, QTY_MAX } from "../shop/rules.ts"
import { type BizState, failure, josa } from "./biz.ts"
import { listProducts } from "./catalog.ts"
import { EXPORT_ROW_MAX, asText, fileSafe, parseCsv, toCsv } from "./csv.ts"
import { badRequest, invalid, keyReused, problem, record } from "./http.ts"
import { type AdminRow, actorOf, passReauth } from "./platform.ts"
import { listOrders } from "./trade.ts"

const TOKEN_MS = 10 * 60_000
const SKU_PATTERN = /^[A-Z]{2}-\d{4}$/
const UPLOAD_MAX_ROWS = 1000
const UPLOAD_MAX_BYTES = 1_048_576
const SALE_CSV = { selling: "판매", discontinued: "중지" } as const
const PRODUCT_CSV_HEADERS = [
  "품번",
  "품명",
  "분류",
  "규격",
  "재질",
  "묶음 낱개 수",
  "낱개 이름",
  "MOQ",
  "주문 단위",
  "기본가",
  "재고",
  "적음 기준",
  "판매",
] as const
const ORDER_CSV_HEADERS = [
  "주문번호",
  "주문일",
  "거래처",
  "상태",
  "결제 수단",
  "결제 상태",
  "결제일",
  "공급가 합계",
  "부가세",
  "합계",
  "환불 금액",
  "환불일",
  "받는 분",
  "연락처",
  "우편번호",
  "주소",
  "상세 주소",
  "택배사",
  "송장 번호",
] as const
const ORDER_STATUS_LABEL: Record<string, string> = {
  awaiting_payment: "입금 대기",
  paid: "결제 완료",
  preparing: "출고 준비",
  shipped: "출고 완료",
  canceled: "취소",
  auto_canceled: "자동 취소",
  cancel_requested: "취소 요청",
  return_requested: "반품 요청",
  returned: "반품 완료",
}
/** 대기 이름(판단 가) — 무통장 「입금 대기」 · 카드 「결제 대기」 */
const waitingLabel = (method: string) =>
  method === "transfer" ? "입금 대기" : "결제 대기"
const PAYMENT_METHOD_LABEL: Record<string, string> = {
  transfer: "무통장 입금",
  card: "카드",
}
const PAYMENT_STATUS_LABEL: Record<string, string> = {
  pending: "결제 대기",
  paid: "결제 완료",
  failed: "결제 실패",
  canceled: "결제 취소",
  refund_pending: "환불 대기",
  refunded: "환불 완료",
}
const DATE_TIME = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
})
/** 시각까지 — 「2026-10-21 09:00」(서울 시각 · 어드민 lib/format.ts formatDateTime과 같다) */
function formatDateTime(d: Date): string {
  const p = Object.fromEntries(
    DATE_TIME.formatToParts(d).map((x) => [x.type, x.value])
  )
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

type Col = (typeof PRODUCT_CSV_HEADERS)[number]
type Cat = { id: string; name: string }
type Change = { label: string; from: string | null; to: string }
type Update = { id: string; next: Partial<Product>; changes: Change[] }

/** products 표 지문 — 미리 보기와 반영 사이에 바뀌었나(어드민 목 snapshotOf와 같은 이치) */
const snapshotOf = async (db: Db) => {
  const [r] = await db<{ h: string }[]>`
    select md5(coalesce(string_agg(p::text, '|' order by p.id), '')) as h from products p`
  return r!.h
}

/** 수식 주입 막이(내려받을 때 붙인 ')를 떼고 앞뒤 빈칸을 뺀다 */
const clean = (v: string | undefined) => {
  const t = (v ?? "").trim()
  return /^'[=+\-@\t\r]/.test(t) ? t.slice(1) : t
}

const LABEL: Partial<Record<keyof Product, string>> = {
  name: "품명",
  categoryId: "분류",
  spec: "규격",
  material: "재질",
  pack: "묶음",
  moq: "MOQ",
  step: "주문 단위",
  listPrice: "기본가",
  stockQty: "재고",
  lowStock: "적음 기준",
  discontinued: "판매",
}

/** 한 줄 → 새 상품 · 고칠 칸 · 바뀌는 것 · 오류 */
function readRow(
  cells: Record<Col, string>,
  base: Product | undefined,
  cats: Cat[]
): { next: Partial<Product>; changes: Change[]; errors: string[] } {
  const errors: string[] = []
  const next: Partial<Product> = {}
  const need = (c: Col) => {
    if (!base && !cells[c])
      errors.push(`「${c}」 칸이 비었습니다 — 새 상품은 채워야 합니다.`)
    return cells[c]
  }
  const text = (c: Col, key: "name" | "spec" | "material", max: number) => {
    const v = key === "material" ? cells[c] : need(c)
    if (!v) return
    // 바뀌지 않은 값은 다시 재지 않는다(예전 규칙으로 들어간 값이 내려받기 → 올리기 왕복을 막지 않게)
    if (base && v === base[key]) return
    if (v.length > max)
      errors.push(`${josa(`「${c}」`, "은/는")} ${max}자까지입니다.`)
    else next[key] = v
  }
  const int = (
    c: Col,
    key: "moq" | "step" | "listPrice" | "stockQty" | "lowStock",
    min: number
  ) => {
    const v = need(c)
    if (!v) return
    const n = Number(v.replaceAll(",", ""))
    const max = key === "listPrice" ? MONEY_MAX : QTY_MAX
    if (!Number.isInteger(n) || n < min || n > max)
      errors.push(
        `${josa(`「${c}」`, "은/는")} ${min} 이상 ${max.toLocaleString("ko-KR")} 이하 정수로 넣어 주십시오(지금 「${v}」).`
      )
    else next[key] = n
  }
  text("품명", "name", 100)
  const cat = need("분류")
  if (cat) {
    const found = cats.find((x) => x.name === cat)
    if (!found)
      errors.push(
        `분류 ${josa(`「${cat}」`, "이/가")} 없습니다 — ${cats.map((x) => x.name).join(" · ")} 가운데 하나로 넣거나 분류 화면에서 먼저 더하십시오.`
      )
    else next.categoryId = found.id
  }
  text("규격", "spec", 60)
  text("재질", "material", 60)
  const per = need("묶음 낱개 수")
  const unit = need("낱개 이름")
  if (per || unit) {
    const n = Number((per || String(base?.pack.per ?? "")).replaceAll(",", ""))
    const u = unit || base?.pack.unit || ""
    if (!Number.isInteger(n) || n < 1)
      errors.push("「묶음 낱개 수」는 1 이상 정수로 넣어 주십시오.")
    else if (!u || u.length > 10)
      errors.push("「낱개 이름」을 10자까지 넣어 주십시오(개 · 장 · 롤 …).")
    else next.pack = { per: n, unit: u }
  }
  int("MOQ", "moq", 1)
  int("주문 단위", "step", 1)
  int("기본가", "listPrice", 1)
  int("재고", "stockQty", 0)
  int("적음 기준", "lowStock", 0)
  const sale = cells["판매"]
  if (sale) {
    if (sale === SALE_CSV.selling) next.discontinued = false
    else if (sale === SALE_CSV.discontinued) next.discontinued = true
    else
      errors.push(
        `「판매」는 「${SALE_CSV.selling}」 또는 「${SALE_CSV.discontinued}」입니다(지금 「${sale}」).`
      )
  }
  const moq = next.moq ?? base?.moq
  const step = next.step ?? base?.step
  if (moq !== undefined && step !== undefined && moq % step !== 0)
    errors.push(
      `${josa(`MOQ ${moq}`, "은/는")} 주문 단위 ${step}의 배수여야 합니다.`
    )

  // 바뀌는 것(고치기만 — 같은 값은 빼고)
  const changes: Change[] = []
  if (base) {
    const show = (k: keyof Product, v: unknown) =>
      k === "categoryId"
        ? (cats.find((x) => x.id === v)?.name ?? String(v))
        : k === "pack"
          ? `${(v as Product["pack"]).per}${(v as Product["pack"]).unit}`
          : k === "discontinued"
            ? v
              ? SALE_CSV.discontinued
              : SALE_CSV.selling
            : String(v)
    for (const k of Object.keys(next) as (keyof Product)[]) {
      if (JSON.stringify(next[k]) === JSON.stringify(base[k])) {
        delete next[k]
        continue
      }
      changes.push({
        label: LABEL[k] ?? k,
        from: show(k, base[k]),
        to: show(k, next[k]),
      })
    }
  }
  return { next, changes, errors }
}

/** POST /admin/excel/products/preview — 200 · 400 · 422(file) */
export async function previewProductUpload(
  sql: Sql,
  me: AdminRow,
  body: unknown,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const b = (body ?? {}) as { csv?: unknown }
  if (typeof b.csv !== "string")
    return badRequest("파일 내용(csv)을 글로 보내 주십시오.")
  const file = (message: string) => invalid([{ field: "file", message }])
  if (b.csv.length > UPLOAD_MAX_BYTES)
    return file("파일이 1MB를 넘습니다. 나눠서 올려 주십시오.")
  let rows: string[][]
  try {
    rows = parseCsv(b.csv)
  } catch (err) {
    return file(
      `CSV를 읽지 못했습니다 — ${(err as Error).message}. 내려받은 양식에 맞춰 다시 저장해 주십시오.`
    )
  }
  if (!rows.length)
    return file("빈 파일입니다. 양식의 머리 줄과 상품 줄을 넣어 주십시오.")
  const head = rows[0]!.map((x) => x.trim())
  if (
    head.length !== PRODUCT_CSV_HEADERS.length ||
    head.some((h, i) => h !== PRODUCT_CSV_HEADERS[i])
  )
    return file(
      `머리 줄이 양식과 다릅니다 — 「${PRODUCT_CSV_HEADERS.join(",")}」 그대로(이름 · 순서) 두십시오. 상품 내려받기로 양식을 받을 수 있습니다. 머리 줄 한글이 깨져 보이면 엑셀에서 「CSV UTF-8」로 다시 저장해 주십시오.`
    )
  const lines = rows.slice(1)
  if (!lines.length)
    return file("상품 줄이 없습니다. 머리 줄 아래에 상품을 넣어 주십시오.")
  if (lines.length > UPLOAD_MAX_ROWS)
    return file(
      `상품 줄이 ${UPLOAD_MAX_ROWS}줄을 넘습니다. 나눠서 올려 주십시오.`
    )

  return sql.begin(async (tx) => {
    // 읽는 동안 상품이 바뀌지 않게(지문과 읽은 값이 같은 때의 것) — 주문은 잠깐 기다린다
    await tx`lock table products in share mode`
    const products = await loadProducts(tx)
    const cats = await tx<
      Cat[]
    >`select id, name from categories order by position`
    const seen = new Set<string>()
    const out: {
      line: number
      sku: string
      kind: "new" | "update" | "same" | "error"
      changes: Change[]
      errors: string[]
    }[] = []
    const creates: Product[] = []
    const updates: Update[] = []
    lines.forEach((r, i) => {
      const line = i + 2
      const cells = Object.fromEntries(
        PRODUCT_CSV_HEADERS.map((h, j) => [h, clean(r[j])])
      ) as Record<Col, string>
      const sku = cells["품번"].toUpperCase()
      const errors: string[] = []
      if (r.length !== PRODUCT_CSV_HEADERS.length)
        errors.push(
          `칸이 ${r.length}개입니다 — 양식은 ${PRODUCT_CSV_HEADERS.length}칸입니다(쉼표가 든 글은 큰따옴표로 감싸 주십시오).`
        )
      if (!SKU_PATTERN.test(sku))
        errors.push("품번은 대문자 둘 · 하이픈 · 숫자 넷입니다(예: BX-0101).")
      else if (seen.has(sku))
        errors.push(
          `${josa(`품번 ${sku}`, "이/가")} 파일 안에 두 번 있습니다 — 한 줄로 합쳐 주십시오.`
        )
      seen.add(sku)
      const base = products.find((p) => p.sku === sku)
      const read = errors.length
        ? { next: {}, changes: [], errors: [] }
        : readRow(cells, base, cats)
      errors.push(...read.errors)
      const kind = errors.length
        ? "error"
        : !base
          ? "new"
          : read.changes.length
            ? "update"
            : "same"
      out.push({
        line,
        sku: sku || "(없음)",
        kind,
        changes: read.changes,
        errors,
      })
      if (kind === "new")
        creates.push({
          id: sku.toLowerCase(),
          sku,
          material: "",
          description: "",
          isNew: false,
          isPick: false,
          returnable: true,
          discontinued: false,
          ...read.next,
        } as Product)
      if (kind === "update")
        updates.push({ id: base!.id, next: read.next, changes: read.changes })
    })
    const counts = {
      new: out.filter((x) => x.kind === "new").length,
      update: out.filter((x) => x.kind === "update").length,
      same: out.filter((x) => x.kind === "same").length,
      error: out.filter((x) => x.kind === "error").length,
    }
    const token = randomBytes(12).toString("base64url")
    await tx`insert into product_uploads ${tx({
      token,
      admin_id: me.id,
      at: new Date(),
      snapshot: await snapshotOf(tx),
      has_errors: counts.error > 0,
      creates: tx.json(creates),
      updates: tx.json(updates),
    })}`
    return { status: 200, body: { token, rows: out, counts } }
  })
}

async function writeProduct(tx: TransactionSql, p: Product, creating: boolean) {
  const row = {
    name: p.name,
    category_id: p.categoryId,
    spec: p.spec,
    material: p.material,
    description: p.description,
    pack_per: p.pack.per,
    pack_unit: p.pack.unit,
    moq: p.moq,
    step: p.step,
    list_price: p.listPrice,
    stock_qty: p.stockQty,
    low_stock: p.lowStock,
    is_new: p.isNew,
    is_pick: p.isPick,
    returnable: p.returnable,
    discontinued: p.discontinued,
  }
  if (creating)
    await tx`insert into products ${tx({ id: p.id, sku: p.sku, ...row })}`
  else await tx`update products set ${tx(row)} where id = ${p.id}`
}

/** POST /admin/excel/products/apply — 200 · 400 · 409 UPLOAD_STALE · UPLOAD_HAS_ERRORS */
export async function applyProductUpload(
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
      "반영은 Idempotency-Key 머리글이 있어야 합니다. 화면을 새로 고친 뒤 다시 시도해 주십시오."
    )
  const b = (body ?? {}) as { token?: unknown }
  if (typeof b.token !== "string")
    return badRequest("미리 보기 token을 보내 주십시오.")
  const token = b.token
  return remembered(
    sql,
    rules,
    `upload:${me.id}`,
    key,
    b,
    async (tx) => {
      // 지문 비교와 쓰기 사이에 주문 · 다른 고치기가 상품을 바꾸지 못하게 표를 잠근다
      await tx`lock table products in share row exclusive mode`
      const [p] = await tx<
        {
          at: Date
          snapshot: string
          has_errors: boolean
          creates: Product[]
          updates: Update[]
        }[]
      >`select * from product_uploads where token = ${token} for update`
      // 반영은 만든 관리자만(1.10.0 — 가져오기 엔진과 같은 규칙)
      if (p && (p as unknown as { admin_id: string }).admin_id !== me.id)
        return importForbidden()
      if (
        !p ||
        Date.now() - p.at.getTime() > TOKEN_MS ||
        p.snapshot !== (await snapshotOf(tx))
      )
        return problem(
          409,
          "UPLOAD_STALE",
          "미리 보기가 지났습니다",
          "미리 보기 뒤 상품이 바뀌었거나 10분이 지났습니다. 파일을 다시 올려 미리 보기를 확인한 뒤 반영하십시오."
        )
      if (p.has_errors)
        return problem(
          409,
          "UPLOAD_HAS_ERRORS",
          "오류 줄이 있어 반영하지 않았습니다",
          "오류 줄이 하나라도 있으면 아무 줄도 반영하지 않습니다. 파일을 고쳐 다시 올려 주십시오."
        )
      const actor = actorOf(me)
      for (const c of p.creates) await writeProduct(tx, c, true)
      const current = new Map(
        (
          await loadProducts(
            tx,
            p.updates.map((u) => u.id)
          )
        ).map((x) => [x.id, x])
      )
      for (const u of p.updates) {
        const prod = current.get(u.id)
        if (!prod) continue
        // 상품마다 바뀐 것을 감사 기록에 — 기본가는 따로(MA03 · MQ08 「가격 변경 이력은 감사 기록으로」)
        const target = {
          type: "product",
          id: prod.id,
          label: `${prod.sku} ${prod.name}`,
        }
        const price = u.changes.find((c) => c.label === "기본가")
        if (price)
          await record(
            tx,
            actor,
            "product.price",
            target,
            `기본가 ${price.from}원 → ${price.to}원(엑셀 올리기)`
          )
        const rest = u.changes.filter((c) => c.label !== "기본가")
        if (rest.length)
          await record(
            tx,
            actor,
            "product.update",
            target,
            `${rest.map((c) => `${c.label} ${c.from} → ${c.to}`).join(" · ")}(엑셀 올리기)`
          )
        await writeProduct(tx, { ...prod, ...u.next }, false)
      }
      for (const c of p.creates)
        await record(
          tx,
          actor,
          "product.create",
          { type: "product", id: c.id, label: `${c.sku} ${c.name}` },
          "상품을 만듦(엑셀 올리기)"
        )
      await tx`delete from product_uploads where token = ${token}`
      await record(
        tx,
        actor,
        "excel.upload",
        { type: "product", id: "upload", label: "상품 올리기" },
        `상품 올리기 반영 — 새로 ${p.creates.length}개 · 고침 ${p.updates.length}개`
      )
      return {
        status: 200,
        body: { created: p.creates.length, updated: p.updates.length },
      }
    },
    keyReused()
  )
}

/** 목록 연산을 쪽마다 불러 거르기 그대로 모두 모은다 — 실패면 그 응답 */
async function allPages<T>(
  get: (page: number) => Promise<Reply>
): Promise<T[] | Reply> {
  const out: T[] = []
  for (let page = 1; ; page++) {
    const r = await get(page)
    if (r.status !== 200) return r
    const b = r.body as { items: T[]; total: number }
    out.push(...b.items)
    if (out.length >= b.total || !b.items.length) return out
  }
}

/** GET /admin/excel/products — CSV(거르기 그대로) */
export async function exportProducts(
  sql: Sql,
  me: AdminRow,
  query: { q?: string; category?: string; stock?: string; sale?: string }
): Promise<FileReply> {
  const r = await allPages<{ id: string }>((page) =>
    listProducts(sql, { ...query, page, size: 100, sort: "sku" }, undefined)
  )
  if (!Array.isArray(r)) return r
  const cats = await sql<Cat[]>`select id, name from categories`
  const byId = new Map(
    (
      await loadProducts(
        sql,
        r.map((x) => x.id)
      )
    ).map((p) => [p.id, p])
  )
  const rows = r.map(({ id }) => {
    const p = byId.get(id)!
    return [
      p.sku,
      p.name,
      cats.find((c) => c.id === p.categoryId)?.name ?? p.categoryId,
      p.spec,
      p.material,
      p.pack.per,
      p.pack.unit,
      p.moq,
      p.step,
      p.listPrice,
      p.stockQty,
      p.lowStock,
      p.discontinued ? SALE_CSV.discontinued : SALE_CSV.selling,
    ]
  })
  await record(
    sql,
    actorOf(me),
    "excel.products",
    { type: "product", id: "export", label: "상품 내려받기" },
    `상품 ${rows.length}개를 내려받음`
  )
  // 이름에 검색어(1.13.0 · 7차 11 — 20자 · 못 쓰는 글자 뺌 · 분류 · 재고 · 판매 거르기는 넣지 않는다)
  return {
    status: 200,
    body: toCsv([[...PRODUCT_CSV_HEADERS], ...rows]),
    fileParty: fileSafe(query.q ?? "", "", 20) || undefined,
  }
}

/** POST /admin/excel/orders — CSV(개인정보 — 최고 관리자 · 비밀번호 다시 확인) */
export async function exportOrders(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  token: string | undefined
): Promise<FileReply> {
  const b = (body ?? {}) as {
    password?: unknown
    q?: string
    status?: string
    method?: string
    from?: string
    to?: string
    accountId?: string
  }
  const denied = await passReauth(sql, token, me, b.password)
  if (denied) return denied
  // 한 번에 전부 — 쪽마다 listOrders가 주문 전체를 다시 읽었다(C 운영-19)
  const all = await listOrders(
    sql,
    rules,
    {
      q: b.q,
      status: b.status,
      method: b.method,
      from: b.from,
      to: b.to,
      accountId: b.accountId,
      all: true,
    },
    undefined
  )
  if (all.status !== 200) return all
  const r = (all.body as { items: { id: string; companyName: string }[] }).items
  // 1만 건 상한(1.12.0 · 6차 고침 25 — 감사 기록 내려받기와 같은 꼴) · 내려받지 않았으니 감사 기록도 없다
  if (r.length > EXPORT_ROW_MAX)
    return invalid([
      {
        field: "from",
        message: `내려받을 주문이 ${r.length.toLocaleString("ko-KR")}건입니다 — 한 번에 1만 건까지입니다. 기간을 좁혀 주십시오.`,
      },
    ])
  const orders = new Map(
    (
      await sql<
        {
          id: string
          number: string
          placed_at: Date
          status: string
          pay_method: string
          pay_status: string
          paid_at: Date | null
          refunded_at: Date | null
          subtotal: number
          vat: number
          total: number
          ship_receiver: string
          ship_phone: string
          ship_zip: string
          ship_address: string
          ship_detail: string | null
          ship_carrier: string | null
          ship_tracking_no: string | null
        }[]
      >`select * from orders where id = any(${r.map((x) => x.id)})`
    ).map((o) => [o.id, o])
  )
  const rows = r.map((x) => {
    const o = orders.get(x.id)!
    return [
      o.number,
      formatDateTime(o.placed_at),
      x.companyName,
      // 대기 이름은 결제 수단으로(판단 가 — 무통장 「입금 대기」 · 카드 「결제 대기」 · 어드민 lib/b2b orderStatusLabel · paymentStatusLabel과 같다)
      o.status === "awaiting_payment"
        ? waitingLabel(o.pay_method)
        : ORDER_STATUS_LABEL[o.status],
      PAYMENT_METHOD_LABEL[o.pay_method],
      o.pay_status === "pending"
        ? waitingLabel(o.pay_method)
        : PAYMENT_STATUS_LABEL[o.pay_status],
      o.paid_at ? formatDateTime(o.paid_at) : "",
      o.subtotal,
      o.vat,
      o.total,
      // 환불은 주문 전체 단위(A13) — 환불 완료 · 카드 취소면 합계 전액
      o.refunded_at ? o.total : "",
      o.refunded_at ? formatDateTime(o.refunded_at) : "",
      o.ship_receiver,
      asText(o.ship_phone),
      asText(o.ship_zip),
      o.ship_address,
      o.ship_detail ?? "",
      o.ship_carrier ?? "",
      o.ship_tracking_no ?? "",
    ]
  })
  await record(
    sql,
    actorOf(me),
    "excel.orders",
    { type: "order", id: "export", label: "주문 내려받기" },
    `주문 ${rows.length}건을 내려받음 — 받는 분 · 연락처 · 주소(개인정보)`
  )
  return {
    status: 200,
    body: toCsv([[...ORDER_CSV_HEADERS], ...rows]),
    // 기간을 보냈으면 파일 이름에 기간(6차 고침 24)
    ...(b.from && b.to
      ? { fileTag: `${b.from.slice(0, 10)}_${b.to.slice(0, 10)}` }
      : {}),
  }
}
