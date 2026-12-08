// CSV 가져오기 엔진(계약 1.10.0 · 변경안 2절) — 공급가 올리기(요청서 1-①) · 주문 일괄 등록(요청서 3)
//  - 읽기: 바이트 상한 1MiB · BOM · UTF-8을 먼저 보고 깨지면 CP949(엑셀 「CSV(쉼표로 분리)」 저장 그대로) · 줄 번호는 파일의 물리 줄(머리 줄 = 1)
//  - 미리 보기는 바꾸지 않고 token을 준다(excel_uploads) — 반영은 만든 관리자만(403 IMPORT_FORBIDDEN) · 10분 · 오류 줄이 있으면 반영 안 함
//  - 지문은 파일이 건드리는 줄만(거래처 판 번호 · 상품 재고 · 가격 · 판매) — 다르면 409 UPLOAD_STALE. 반영은 한 트랜잭션(전부 또는 아무것도)
import { randomBytes } from "node:crypto"

import type { Sql, TransactionSql } from "postgres"

import { nowMs } from "../clock.ts"
import type { Settings } from "../contract-types.ts"
import { remembered } from "../idempotency.ts"
import type { FileReply, Reply } from "../reply.ts"
import {
  type Account,
  type Db,
  type Product,
  loadAccount,
  loadProducts,
} from "../shop/data.ts"
import { addressOf, createOrder } from "../shop/orders.ts"
import {
  INT_MAX,
  MONEY_MAX,
  QTY_MAX,
  offered,
  priceFor,
  totalsOf,
} from "../shop/rules.ts"
import { fileSafe, parseCsvRecords, toCsv } from "./csv.ts"
import { badRequest, invalid, keyReused, problem, record } from "./http.ts"
import { type AdminRow, actorOf } from "./platform.ts"

// 상한 근거(6차 고침 12) — 숫자마다 근거를 남긴다
// - 주문 파일: 1MiB · 1,000줄 · 200주문 — 운영 메일 수단 한도에 맞춰 정함(지금 스테이징 메일은 Apps Script 일반 Gmail 계정 하루 100명)
// - 공급가 파일: 4MiB — 데모 배포처 Vercel 함수 요청 본문 4.5MB 고정(공식 문서 vercel.com/docs/functions/limitations) 안쪽 · 스테이징 Cloud Run은 32MiB.
//   줄 수 대신 「바뀌는 줄 1,000」 — 받은 양식(바뀌지 않는 줄 포함)을 그대로 올려도 되게. 반영 실측: 묶어 쓰기 1,000줄 → 시험 w11-price-import
const MAX_BYTES = 1_048_576
const MAX_ROWS = 1000
const PRICE_MAX_BYTES = 4 * 1_048_576
const PRICE_CHANGES_MAX = 1000
const TOKEN_MS = 10 * 60_000
const KEEP_MS = 60 * 60_000
const ORDERS_MAX = 200

// ── 엔진(도메인 없음 — 다른 프로젝트에도 쓸 수 있음) ───────────────────────────

/** 파일 바이트 → 글 — BOM · UTF-8을 먼저 보고, 깨지면 CP949(Node ICU의 euc-kr 디코더) */
export function decodeCsv(bytes: Uint8Array): string {
  const b =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b)
  } catch {
    return new TextDecoder("euc-kr").decode(b)
  }
}

const fileErr = (message: string) => invalid([{ field: "file", message }])

/** ="06236" → 06236(엑셀 글 칸 — lib/csv asText 꼴). 그 밖은 그대로 */
const unwrapText = (v: string) => {
  const m = /^\s*="(.*)"\s*$/.exec(v)
  return m ? m[1]! : v
}

type Line = { cells: string[]; line: number }

/** 읽기 — 크기 · 머리 줄 · 줄 수. 틀리면 422(field file) */
function readFile(
  bytes: Uint8Array | null,
  headers: readonly string[],
  what: string,
  limits: { bytes: number; rows: number | null; tooBig: string } = {
    bytes: MAX_BYTES,
    rows: MAX_ROWS,
    tooBig: "파일이 1MB를 넘습니다. 나눠서 올려 주십시오.",
  }
): Line[] | Reply {
  if (!bytes || !bytes.length) return fileErr("CSV 파일을 선택해 주십시오.")
  if (bytes.length > limits.bytes) return fileErr(limits.tooBig)
  let rows: Line[]
  try {
    rows = parseCsvRecords(decodeCsv(bytes))
  } catch (err) {
    return fileErr(
      `CSV를 읽지 못했습니다 — ${(err as Error).message}. 내려받은 양식에 맞춰 다시 저장해 주십시오.`
    )
  }
  if (!rows.length)
    return fileErr(
      `빈 파일입니다. 양식의 머리 줄과 ${what} 줄을 넣어 주십시오.`
    )
  const head = rows[0]!.cells.map((x) => x.trim())
  if (head.length !== headers.length || head.some((h, i) => h !== headers[i]))
    return fileErr(
      `머리 줄이 양식과 다릅니다 — 「${headers.join(",")}」 그대로(이름 · 순서) 두십시오. 머리 줄 한글이 깨져 보이면 엑셀에서 「CSV UTF-8」로 다시 저장해 주십시오.`
    )
  // 엑셀 글 칸 ="…"(앞 0을 지키려고 내려받기 · 양식이 쓰는 꼴 — 6차 고침 13)은 감쌈을 벗겨 읽는다
  const lines = rows
    .slice(1)
    .map((r) => ({ ...r, cells: r.cells.map(unwrapText) }))
  if (!lines.length)
    return fileErr(`${what} 줄이 없습니다. 머리 줄 아래에 넣어 주십시오.`)
  if (limits.rows !== null && lines.length > limits.rows)
    return fileErr(
      `${what} 줄이 ${limits.rows.toLocaleString("ko-KR")}줄을 넘습니다. 나눠서 올려 주십시오.`
    )
  return lines
}

/** 미리 보기 저장 — 1시간 지난 줄은 이때 치운다 */
async function savePlan(
  db: Db,
  kind: "prices" | "orders",
  me: AdminRow,
  hasErrors: boolean,
  fingerprint: unknown,
  plan: unknown
): Promise<string> {
  await db`delete from excel_uploads where at < ${new Date(Date.now() - KEEP_MS)}`
  const token = randomBytes(12).toString("base64url")
  await db`insert into excel_uploads ${db({
    token,
    kind,
    admin_id: me.id,
    at: new Date(),
    has_errors: hasErrors,
    fingerprint: db.json(fingerprint as never),
    plan: db.json(plan as never),
  })}`
  return token
}

const stale = () =>
  problem(
    409,
    "UPLOAD_STALE",
    "미리 보기가 지났습니다",
    "미리 보기 뒤 거래처나 상품이 바뀌었거나 10분이 지났습니다. 파일을 다시 올려 미리 보기를 확인한 뒤 반영하십시오."
  )
export const importForbidden = () =>
  problem(
    403,
    "IMPORT_FORBIDDEN",
    "다른 관리자의 미리 보기입니다",
    "이 미리 보기는 다른 관리자가 만들었습니다. 파일을 다시 올려 주십시오."
  )

/** 반영할 미리 보기 — 없음 · 10분 지남 409 UPLOAD_STALE · 남이 만듦 403 IMPORT_FORBIDDEN · 오류 줄 409 UPLOAD_HAS_ERRORS */
async function takePlan<F, P>(
  tx: TransactionSql,
  kind: "prices" | "orders",
  me: AdminRow,
  token: string
): Promise<{ fingerprint: F; plan: P } | Reply> {
  const [u] = await tx<
    {
      kind: string
      admin_id: string
      at: Date
      has_errors: boolean
      fingerprint: F
      plan: P
    }[]
  >`select * from excel_uploads where token = ${token} for update`
  if (!u || u.kind !== kind || Date.now() - u.at.getTime() > TOKEN_MS)
    return stale()
  if (u.admin_id !== me.id) return importForbidden()
  if (u.has_errors)
    return problem(
      409,
      "UPLOAD_HAS_ERRORS",
      "오류 줄이 있어 반영하지 않았습니다",
      "오류 줄이 하나라도 있으면 아무 줄도 반영하지 않습니다. 파일을 고쳐 다시 올려 주십시오."
    )
  return { fingerprint: u.fingerprint, plan: u.plan }
}

const isReply = (v: unknown): v is Reply =>
  typeof v === "object" && v !== null && "status" in v && "body" in v

const needKey = () =>
  problem(
    400,
    "IDEMPOTENCY_KEY_REQUIRED",
    "요청 키가 없습니다",
    "반영은 Idempotency-Key 머리글이 있어야 합니다. 화면을 새로 고친 뒤 다시 시도해 주십시오."
  )

const tokenOf = (body: unknown) => {
  const t = (body as { token?: unknown } | null)?.token
  return typeof t === "string" ? t : null
}

// ── 공급가(요청서 1-①) ────────────────────────────────────

const PRICE_HEADERS = [
  "사업자등록번호",
  "상호",
  "품번",
  "품명",
  "공급가",
] as const

const bizNoView = (n: string) =>
  `${n.slice(0, 3)}-${n.slice(3, 5)}-${n.slice(5)}`

type PricePlan = {
  accountId: string
  productId: string
  price: number | null
}[]

/** POST /admin/excel/prices/preview */
export async function previewPrices(
  sql: Sql,
  me: AdminRow,
  bytes: Uint8Array | null
): Promise<Reply> {
  const lines = readFile(bytes, PRICE_HEADERS, "공급가", {
    bytes: PRICE_MAX_BYTES,
    rows: null,
    tooBig: `파일이 ${PRICE_MAX_BYTES / 1_048_576}MB를 넘습니다. 바꾼 줄만 남겨 다시 올려 주십시오(바뀌지 않는 줄은 지워도 됩니다).`,
  })
  if (!Array.isArray(lines)) return lines
  const byBiz = new Map(
    (
      await sql<{ id: string; biz_no: string }[]>`
        select id, biz_no from accounts where status in ('approved', 'suspended')`
    ).map((a) => [a.biz_no, a.id])
  )
  const bySku = new Map((await loadProducts(sql)).map((p) => [p.sku, p]))
  const accounts = new Map<string, Account>()
  const seen = new Set<string>()
  const plan: PricePlan = []
  const rows = []
  for (const { cells, line } of lines) {
    const bizRaw = (cells[0] ?? "").trim()
    const sku = (cells[2] ?? "").trim().toUpperCase()
    const priceRaw = (cells[4] ?? "").trim()
    const errors: string[] = []
    const accId = byBiz.get(bizRaw.replaceAll("-", "")) ?? null
    if (!accId)
      errors.push(
        `${line}행: 사업자등록번호 ${bizRaw || "(빈 칸)"}인 거래처(승인 · 정지)가 없습니다. 공급가 내려받기 양식의 번호를 쓰십시오.`
      )
    let acc: Account | null = null
    if (accId) {
      acc = accounts.get(accId) ?? (await loadAccount(sql, accId))
      if (acc) accounts.set(accId, acc)
    }
    const p = bySku.get(sku) ?? null
    if (!p)
      errors.push(`${line}행: 품번 ${sku || "(빈 칸)"}인 상품이 없습니다.`)
    let price: number | null = null
    if (priceRaw === "-") price = null
    else if (/^[0-9]+$/.test(priceRaw.replaceAll(",", ""))) {
      price = Number(priceRaw.replaceAll(",", ""))
      if (price < 1 || price > MONEY_MAX) {
        errors.push(
          `${line}행: 공급가는 1-${MONEY_MAX.toLocaleString("ko-KR")}원 정수 또는 「-」(지움)입니다.`
        )
        price = null
      }
    } else
      errors.push(
        `${line}행: 공급가 「${priceRaw || "(빈 칸)"}」 — 1-${MONEY_MAX.toLocaleString("ko-KR")}원 정수를 넣거나 지우려면 「-」를 넣으십시오.`
      )
    if (acc && p && price !== null && !offered(acc, p))
      errors.push(
        `${line}행: ${p.sku}는 이 거래처가 살 수 없는 상품입니다(판매 상품 · 공개 대상). 거래처의 판매 상품을 먼저 여십시오.`
      )
    if (acc && p) {
      const k = `${acc.id}:${p.id}`
      if (seen.has(k))
        errors.push(
          `${line}행: 같은 거래처 · 품번이 앞 줄에 있습니다(뒤 줄이 오류).`
        )
      seen.add(k)
    }
    const from = acc && p ? (acc.contractPrices.get(p.id) ?? null) : null
    const kind = errors.length ? "error" : from === price ? "same" : "change"
    if (kind === "change")
      plan.push({ accountId: acc!.id, productId: p!.id, price })
    rows.push({
      line,
      bizNo: bizRaw,
      sku,
      companyName: acc?.company.name ?? null,
      productName: p?.name ?? null,
      from,
      to: errors.length ? null : price,
      kind,
      errors,
    })
  }
  const counts = {
    change: rows.filter((r) => r.kind === "change").length,
    same: rows.filter((r) => r.kind === "same").length,
    error: rows.filter((r) => r.kind === "error").length,
  }
  if (counts.change > PRICE_CHANGES_MAX)
    return fileErr(
      `바뀌는 공급가가 ${counts.change.toLocaleString("ko-KR")}줄입니다. 한 번에 ${PRICE_CHANGES_MAX.toLocaleString("ko-KR")}줄까지 올릴 수 있습니다 — 나눠서 올려 주십시오(바뀌지 않는 줄은 세지 않습니다).`
    )
  const ids = [...new Set(plan.map((x) => x.accountId))]
  const versions = ids.length
    ? await sql<{ id: string; pricing_version: number }[]>`
        select id, pricing_version from accounts where id = any(${ids})`
    : []
  const token = await savePlan(
    sql,
    "prices",
    me,
    counts.error > 0,
    Object.fromEntries(versions.map((v) => [v.id, v.pricing_version])),
    plan
  )
  // 줄 목록은 바뀜 · 오류만(그대로인 줄은 수만 — 받은 양식을 통째로 올려도 응답이 커지지 않게 · 데모 Vercel 응답 4.5MB)
  return {
    status: 200,
    body: {
      token,
      counts,
      accounts: ids.length,
      rows: rows.filter((r) => r.kind !== "same"),
    },
  }
}

/** POST /admin/excel/prices/apply — 거래처 id 순서로 줄 잠금 · 판 번호 대조 · 바뀐 거래처만 판 번호 +1 · 감사 account.pricing(거래처마다 한 줄) */
export async function applyPrices(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!key) return needKey()
  const token = tokenOf(body)
  if (!token) return badRequest("미리 보기 token을 보내 주십시오.")
  return remembered(
    sql,
    rules,
    `price-import:${me.id}`,
    key,
    { token },
    async (tx) => {
      const t = await takePlan<Record<string, number>, PricePlan>(
        tx,
        "prices",
        me,
        token
      )
      if (isReply(t)) return t
      const ids = Object.keys(t.fingerprint).sort()
      const cur = await tx<
        { id: string; pricing_version: number; company_name: string }[]
      >`
        select id, pricing_version, company_name from accounts
        where id = any(${ids}) and status in ('approved', 'suspended') order by id for update`
      if (
        cur.length !== ids.length ||
        cur.some((a) => a.pricing_version !== t.fingerprint[a.id])
      )
        return stale()
      const actor = actorOf(me)
      for (const a of cur) {
        const mine = t.plan.filter((x) => x.accountId === a.id)
        // 묶어 쓰기(한 거래처에 문장 둘) — 줄마다 한 문장이던 때 1,000줄 0.44초 · 10,000줄 4.6초(로컬 실측 2026-11-13)
        const gone = mine
          .filter((x) => x.price === null)
          .map((x) => x.productId)
        const set = mine.filter((x) => x.price !== null)
        if (gone.length)
          await tx`delete from account_prices where account_id = ${a.id} and product_id = any(${gone})`
        if (set.length)
          await tx`insert into account_prices (account_id, product_id, pack_price)
            select ${a.id}, x.product_id, x.pack_price
            from unnest(${set.map((x) => x.productId)}::text[], ${set.map((x) => x.price as number)}::int[]) as x(product_id, pack_price)
            on conflict (account_id, product_id) do update set pack_price = excluded.pack_price`
        await tx`update accounts set pricing_version = pricing_version + 1 where id = ${a.id}`
        await record(
          tx,
          actor,
          "account.pricing",
          { type: "account", id: a.id, label: a.company_name },
          `공급가 ${mine.length}건 바꿈(CSV 올리기 — 정함 ${set.length} · 지움 ${gone.length})`
        )
      }
      await tx`delete from excel_uploads where token = ${token}`
      return {
        status: 200,
        body: { accounts: cur.length, changed: t.plan.length },
      }
    },
    keyReused()
  )
}

/** GET /admin/excel/prices — 공급가 내려받기(올리기 양식) · accountId면 그 거래처가 살 수 있는 상품 전부(공급가 없으면 「-」) · 없으면 정한 공급가 줄만 · 운영자도 · 감사 excel.prices */
export async function exportPrices(
  sql: Sql,
  me: AdminRow,
  accountId: string | undefined
): Promise<FileReply> {
  let rows: (string | number)[][]
  // 거래처 양식이면 파일 이름에 상호(1.12.0 · 6차 고침 31)
  let party: string | undefined
  if (accountId) {
    const a = await loadAccount(sql, accountId)
    if (!a || (a.status !== "approved" && a.status !== "suspended"))
      return problem(
        404,
        "NOT_FOUND",
        "거래처를 찾을 수 없습니다",
        `${accountId} 거래처가 없습니다. 목록에서 다시 찾아 주십시오.`
      )
    party = fileSafe(a.company.name, a.id)
    rows = (await loadProducts(sql))
      .filter((p) => offered(a, p))
      .sort((x, y) => x.sku.localeCompare(y.sku))
      .map((p) => [
        bizNoView(a.company.bizNo),
        a.company.name,
        p.sku,
        p.name,
        a.contractPrices.get(p.id) ?? "-",
      ])
  } else
    rows = (
      await sql<
        {
          biz_no: string
          company_name: string
          sku: string
          name: string
          pack_price: number
        }[]
      >`
        select a.biz_no, a.company_name, p.sku, p.name, ap.pack_price
        from account_prices ap join accounts a on a.id = ap.account_id join products p on p.id = ap.product_id
        where a.status in ('approved', 'suspended') order by a.company_name, p.sku`
    ).map((r) => [
      bizNoView(r.biz_no),
      r.company_name,
      r.sku,
      r.name,
      r.pack_price,
    ])
  await record(
    sql,
    actorOf(me),
    "excel.prices",
    { type: "account", id: accountId ?? "export", label: "공급가 내려받기" },
    `공급가 ${rows.length}줄을 내려받음${accountId ? ` — 거래처 ${accountId}` : ""}`
  )
  return {
    status: 200,
    body: toCsv([[...PRICE_HEADERS], ...rows]),
    ...(party ? { fileParty: party } : {}),
  }
}

// ── 주문 일괄 등록(요청서 3 · 결정 ⑤ ⑥) ────────────────────────

const ORDER_HEADERS = [
  "주문 묶음",
  "사업자등록번호",
  "품번",
  "수량",
  "받는 분",
  "연락처",
  "우편번호",
  "주소",
  "상세",
  "메모",
] as const
const SHIP_COLS = [4, 5, 6, 7, 8, 9] as const

type OrderPlan = {
  group: string
  accountId: string
  items: { productId: string; quantity: number; packPrice: number }[]
  shipping: {
    receiver: string
    phone: string
    zip: string
    address: string
    detail: string | null
  }
  memo: string | null
}[]
type OrderPrint = {
  accounts: Record<string, [string, number]>
  products: Record<string, [number, boolean, number, number, number]>
}

const productPrint = (
  p: Product
): [number, boolean, number, number, number] => [
  p.stockQty,
  p.discontinued,
  p.moq,
  p.step,
  p.listPrice,
]

/** POST /admin/excel/orders/preview */
export async function previewOrders(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  bytes: Uint8Array | null
): Promise<Reply> {
  const lines = readFile(bytes, ORDER_HEADERS, "주문")
  if (!Array.isArray(lines)) return lines
  const byBiz = new Map(
    (
      await sql<{ id: string; biz_no: string; status: string }[]>`
        select id, biz_no, status from accounts where status in ('approved', 'suspended')`
    ).map((a) => [a.biz_no, a])
  )
  const products = await loadProducts(sql)
  const bySku = new Map(products.map((p) => [p.sku, p]))
  const accounts = new Map<string, Account>()
  const used = new Map<string, number>()
  type Group = {
    group: string
    first: string[]
    acc: Account | null
    lines: { p: Product; quantity: number }[]
    errors: string[]
    rowErrors: boolean
  }
  const groups = new Map<string, Group>()
  const rows = []
  for (const { cells, line } of lines) {
    const c = (i: number) => (cells[i] ?? "").trim()
    const group = c(0)
    const bizRaw = c(1)
    const sku = c(2).toUpperCase()
    const qtyRaw = c(3).replaceAll(",", "")
    const errors: string[] = []
    if (group.length < 1 || group.length > 50)
      errors.push(
        `${line}행: 주문 묶음을 1-50자로 넣어 주십시오(같은 값인 줄이 한 주문).`
      )
    const a = byBiz.get(bizRaw.replaceAll("-", "")) ?? null
    let acc: Account | null = null
    if (!a)
      errors.push(
        `${line}행: 사업자등록번호 ${bizRaw || "(빈 칸)"}인 거래처가 없습니다.`
      )
    else if (a.status !== "approved")
      errors.push(`${line}행: 정지된 거래처입니다 — 정지 해제 뒤 등록하십시오.`)
    else {
      acc = accounts.get(a.id) ?? (await loadAccount(sql, a.id))
      if (acc) accounts.set(a.id, acc)
      if (acc && !acc.permissions.transfer)
        errors.push(
          `${line}행: 이 거래처의 등급은 무통장 입금을 쓸 수 없습니다(일괄 등록은 무통장 — 결정 ⑤).`
        )
    }
    const p = bySku.get(sku) ?? null
    if (!p)
      errors.push(`${line}행: 품번 ${sku || "(빈 칸)"}인 상품이 없습니다.`)
    else if (acc && (p.discontinued || !offered(acc, p)))
      errors.push(
        `${line}행: ${p.sku}는 이 거래처가 살 수 없는 상품입니다(판매 중지 · 판매 상품 · 공개 대상).`
      )
    const quantity = /^[0-9]+$/.test(qtyRaw) ? Number(qtyRaw) : null
    if (quantity === null || quantity < 1 || quantity > QTY_MAX)
      errors.push(
        `${line}행: 수량을 1-${QTY_MAX.toLocaleString("ko-KR")} 정수(묶음)로 넣어 주십시오.`
      )
    else if (p) {
      if (quantity < p.moq)
        errors.push(`${line}행: 최소 주문 ${p.moq}묶음 · 수량 ${quantity}`)
      else if (quantity % p.step)
        errors.push(
          `${line}행: 주문 단위 ${p.step}묶음의 배수로 · 수량 ${quantity}`
        )
      const total = (used.get(p.id) ?? 0) + quantity
      used.set(p.id, total)
      if (total > p.stockQty)
        errors.push(
          `${line}행: 재고 ${p.stockQty} · 수량 ${total}(파일 안 같은 상품 합)`
        )
    }
    // 묶음 — 거래처 · 받는 곳은 첫 줄 값, 다른 줄은 비우거나 같게
    let g = groups.get(group)
    if (!g && group) {
      g = {
        group,
        first: [...cells],
        acc,
        lines: [],
        errors: [],
        rowErrors: false,
      }
      groups.set(group, g)
    } else if (g) {
      if (acc && g.acc && acc.id !== g.acc.id)
        errors.push(`${line}행: 같은 주문 묶음에 다른 거래처가 있습니다.`)
      if (
        SHIP_COLS.some(
          (i) => c(i) !== "" && c(i) !== (g!.first[i] ?? "").trim()
        )
      )
        errors.push(
          `${line}행: 받는 분 · 연락처 · 우편번호 · 주소 · 상세 · 메모는 묶음 첫 줄과 같게 하거나 비워 두십시오.`
        )
    }
    if (g) {
      if (errors.length) g.rowErrors = true
      else if (p && quantity !== null) g.lines.push({ p, quantity })
    }
    rows.push({
      line,
      group,
      bizNo: bizRaw,
      sku,
      quantity,
      kind: errors.length ? "error" : "ok",
      errors,
    })
  }
  if (groups.size > ORDERS_MAX)
    return fileErr(
      `주문 묶음이 ${ORDERS_MAX}개를 넘습니다. 나눠서 올려 주십시오.`
    )
  const plan: OrderPlan = []
  const orders = []
  for (const g of groups.values()) {
    const f = (i: number) => (g.first[i] ?? "").trim()
    const shipping = addressOf({
      receiver: f(4),
      phone: f(5),
      // 엑셀이 우편번호를 숫자로 읽어 앞 0을 뗀 네 자리(6236)는 다섯 자리로(6차 고침 13 — 실측)
      zip: /^[0-9]{4}$/.test(f(6)) ? `0${f(6)}` : f(6),
      address: f(7),
      detail: f(8) || null,
    })
    if (!shipping)
      g.errors.push(
        "받는 분(30자) · 연락처(0으로 시작하는 번호) · 우편번호(숫자 5자리) · 주소(120자) · 상세(60자)를 묶음 첫 줄에서 확인해 주십시오."
      )
    const memo = f(9) || null
    if (memo && memo.length > 200) g.errors.push("메모는 200자까지입니다.")
    let total: number | null = null
    if (g.acc && g.lines.length) {
      const priced = g.lines.map((l) => ({
        packPrice: priceFor(g.acc!, l.p).packPrice,
        quantity: l.quantity,
      }))
      if (priced.some((x) => x.packPrice < 1))
        g.errors.push("0원인 품목이 있습니다 — 거래처 가격을 확인하십시오.")
      total = totalsOf(priced, rules.vatRate).total
      if (total > INT_MAX)
        g.errors.push(
          `한 주문 합계는 ${INT_MAX.toLocaleString("ko-KR")}원을 넘을 수 없습니다 — 묶음을 나눠 주십시오.`
        )
    }
    const bad = g.errors.length > 0 || g.rowErrors
    if (!bad && g.acc && shipping)
      plan.push({
        group: g.group,
        accountId: g.acc.id,
        items: g.lines.map((l) => ({
          productId: l.p.id,
          quantity: l.quantity,
          packPrice: priceFor(g.acc!, l.p).packPrice,
        })),
        shipping,
        memo,
      })
    orders.push({
      group: g.group,
      accountId: g.acc?.id ?? null,
      companyName: g.acc?.company.name ?? null,
      lineCount: g.lines.length,
      total: bad ? null : total,
      errors: g.errors,
    })
  }
  const errorRows = rows.filter((r) => r.kind === "error").length
  const hasErrors = errorRows > 0 || orders.some((o) => o.errors.length > 0)
  const accIds = [...new Set(plan.map((x) => x.accountId))]
  const versions = accIds.length
    ? await sql<{ id: string; status: string; pricing_version: number }[]>`
        select id, status, pricing_version from accounts where id = any(${accIds})`
    : []
  const pids = new Set(plan.flatMap((x) => x.items.map((i) => i.productId)))
  const print: OrderPrint = {
    accounts: Object.fromEntries(
      versions.map((v) => [v.id, [v.status, v.pricing_version]])
    ),
    products: Object.fromEntries(
      products.filter((p) => pids.has(p.id)).map((p) => [p.id, productPrint(p)])
    ),
  }
  const token = await savePlan(sql, "orders", me, hasErrors, print, plan)
  return {
    status: 200,
    body: {
      token,
      counts: {
        orders: plan.length,
        lines: rows.length - errorRows,
        error: errorRows,
      },
      orders,
      rows,
    },
  }
}

/** POST /admin/excel/orders/apply — 상품 · 거래처 줄 잠금 · 지문 대조 · 주문마다 보통 주문과 같게(createOrder) · 감사 order.import 한 줄 */
export async function applyOrders(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!key) return needKey()
  const token = tokenOf(body)
  if (!token) return badRequest("미리 보기 token을 보내 주십시오.")
  return remembered(
    sql,
    rules,
    `order-import:${me.id}`,
    key,
    { token },
    async (tx) => {
      const t = await takePlan<OrderPrint, OrderPlan>(tx, "orders", me, token)
      if (isReply(t)) return t
      const pids = Object.keys(t.fingerprint.products).sort()
      const products = new Map(
        (await loadProducts(tx, pids, { lock: true })).map((p) => [p.id, p])
      )
      const aids = Object.keys(t.fingerprint.accounts).sort()
      const accs = await tx<
        { id: string; status: string; pricing_version: number }[]
      >`
        select id, status, pricing_version from accounts where id = any(${aids}) order by id for update`
      const changed =
        products.size !== pids.length ||
        pids.some(
          (id) =>
            JSON.stringify(productPrint(products.get(id)!)) !==
            JSON.stringify(t.fingerprint.products[id])
        ) ||
        accs.length !== aids.length ||
        accs.some(
          (a) =>
            JSON.stringify([a.status, a.pricing_version]) !==
            JSON.stringify(t.fingerprint.accounts[a.id])
        )
      if (changed) return stale()
      const now = await nowMs(tx)
      const made: { group: string; id: string; number: string }[] = []
      for (const o of t.plan) {
        const acc = (await loadAccount(tx, o.accountId))!
        const items = o.items.map((i) => ({
          p: products.get(i.productId)!,
          quantity: i.quantity,
          packPrice: i.packPrice,
        }))
        const totals = totalsOf(
          items.map((i) => ({ packPrice: i.packPrice, quantity: i.quantity })),
          rules.vatRate
        )
        const r = await createOrder(
          tx,
          rules,
          acc,
          {
            items,
            totals,
            shipping: o.shipping,
            memo: o.memo,
            priceSource: "admin",
            quoteId: null,
            method: "transfer",
            agreements: [],
            createdBy: me.name,
          },
          now
        )
        made.push({ group: o.group, ...r })
      }
      if (made.length)
        await record(
          tx,
          actorOf(me),
          "order.import",
          { type: "order", id: "import", label: "주문 일괄 등록" },
          `주문 ${made.length}건을 등록함 — ${made[0]!.number} - ${made.at(-1)!.number}`
        )
      await tx`delete from excel_uploads where token = ${token}`
      return { status: 200, body: { created: made.length, orders: made } }
    },
    keyReused()
  )
}
