// 어드민 가입 신청(M02) · 거래처 · 가격(M03) · 등급(M04) — 어드민 레포의 목(lib/mock/signups.ts · dealers.ts · grades.ts)과 같은 판정 · 문구 · 감사 기록
// 거래처 표는 사용자 웹과 같은 accounts — 어드민이 바꾸면 거래처 화면에 바로(목에서는 이어지지 않던 것 — W4b부터)
// 승인 · 반려는 거래처에 메일을 쌓는다(A16 — 어드민 목은 「백엔드 몫」이라 보내지 않았다 · 사용자 웹 시험 약속과 같은 글)
import { createHash, randomBytes } from "node:crypto"

import {
  dealerMatches,
  fieldProblem,
  matches,
  productTexts,
} from "../search.ts"
import {
  DEALER_SEARCH_FIELDS,
  PRODUCT_SEARCH_FIELDS,
} from "../contract-types.ts"
import { sniffImage } from "../shop/account.ts"
import type { Fragment, Sql, TransactionSql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { nowMs } from "../clock.ts"
import { remembered } from "../idempotency.ts"
import type { Reply } from "../reply.ts"
import {
  type Account,
  type Db,
  type Product,
  loadAccount,
  loadProducts,
} from "../shop/data.ts"
import { MONEY_MAX, notOfferedBy, offered, priceFor } from "../shop/rules.ts"
import {
  type BizState,
  LONG_ADDRESS,
  LONG_COMPANY,
  failure,
  formatRate,
  formatWon,
  josa,
  sameOffer,
} from "./biz.ts"
import {
  type FieldError,
  badRequest,
  can,
  forbidden,
  invalid,
  keyReused,
  pageOf,
  paging,
  problem,
  record,
} from "./http.ts"
import { dropSessions } from "../session.ts"
import * as staff from "../staff.ts"
import { type AdminRow, actorOf } from "./platform.ts"

const REJECT_REASON_MIN = 2
const REJECT_REASON_MAX = 300
const DEFAULT_GRADE = "B"
const GRADE_NAME_MAX = 20
const EPOCH = new Date(0).toISOString()

type AccountRow = {
  id: string
  email: string
  status: string
  reject_reason: string | null
  grade_id: string | null
  company_name: string
  biz_no: string
  ceo: string
  address: string
  phone: string
  manager_name: string
  manager_phone: string
  manager_email: string
  discount_rate: string
  offer_all: boolean
  offer_except: string[]
  offer_categories: string[]
  applied_at: Date | null
  biz_cert_file_id: string | null
  biz_cert_name: string | null
  biz_cert_size: number | null
  biz_cert_type: string | null
  previous_reject_reason: string | null
  tax_info: Record<string, string> | null
  zip: string | null
}
const rowsOf = (db: Db, where: Fragment) =>
  db<AccountRow[]>`select * from accounts where ${where}`

async function grades(db: Db) {
  return db<
    {
      id: string
      name: string
      can_quote: boolean
      can_card: boolean
      can_transfer: boolean
      position: number
    }[]
  >`
    select * from grades order by position, id`
}

// ── 가입 신청 ──────────────────────────────────────────────

const isSignup = (a: { status: string }) =>
  a.status === "pending" || a.status === "rejected"
const signupNotFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "가입 신청을 찾을 수 없습니다",
    `${id} 가입 신청이 없습니다. 이미 승인돼 거래처가 됐거나 주소가 틀렸을 수 있습니다. 목록에서 다시 찾아 주십시오.`
  )

const signupSummary = (a: AccountRow) => ({
  id: a.id,
  companyName: a.company_name,
  bizNo: a.biz_no,
  managerName: a.manager_name,
  status: a.status,
  appliedAt: a.applied_at ? a.applied_at.toISOString() : EPOCH,
  resubmitted: !!a.previous_reject_reason,
})
const signupDetail = (a: AccountRow) => ({
  ...signupSummary(a),
  email: a.email,
  company: {
    name: a.company_name,
    bizNo: a.biz_no,
    ceo: a.ceo,
    address: a.address,
    phone: a.phone,
    zip: a.zip ?? null,
  },
  manager: {
    name: a.manager_name,
    phone: a.manager_phone,
    email: a.manager_email,
  },
  rejectReason: a.status === "rejected" ? a.reject_reason : null,
  previousRejectReason: a.previous_reject_reason,
  bizCert: {
    name: a.biz_cert_name ?? "사업자등록증.pdf",
    size: a.biz_cert_size ?? 0,
    contentType: a.biz_cert_type ?? "application/pdf",
    url: `/api/admin/signups/${encodeURIComponent(a.id)}/biz-cert`,
  },
})

const RESUBMIT_REASON =
  "사업자등록증 파일의 번호를 읽을 수 없습니다. 선명한 파일로 다시 올려 주십시오."

function manySignups() {
  const t0 = Date.now()
  return Array.from({ length: 63 }, (_, i) => ({
    id: `acc-many-${String(i + 1).padStart(2, "0")}`,
    companyName: `견본포장 ${i + 1}호점`,
    bizNo: `999${String(8800000 + i * 7).padStart(7, "0")}`,
    managerName: `담당자${i + 1}`,
    status: i % 9 === 4 ? "rejected" : "pending",
    appliedAt: new Date(t0 - (i + 1) * 5 * 3_600_000).toISOString(),
    resubmitted: i % 11 === 3,
  }))
}

export async function listSignups(
  sql: Sql,
  query: {
    q?: string
    field?: string
    status?: string
    sort?: string
    page?: number
    size?: number
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, field, status, sort = "appliedAt" } = query
  const badField = fieldProblem(field, DEALER_SEARCH_FIELDS)
  if (badField) return badRequest(badField)
  if (status !== undefined && status !== "pending" && status !== "rejected")
    return badRequest("상태(status)는 pending · rejected 가운데 하나입니다.")
  if (sort !== "appliedAt" && sort !== "-appliedAt")
    return badRequest("정렬(sort)은 appliedAt · -appliedAt 가운데 하나입니다.")
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 80)
  const all = await rowsOf(sql, sql`status in ('pending', 'rejected')`)
  let rows = all.map(signupSummary)
  if (st === "none" || st === "empty") rows = []
  if (st === "many") rows = manySignups()
  if (st === "long")
    rows = rows.map((r) => ({
      ...r,
      companyName: LONG_COMPANY,
      managerName: "아주긴이름의담당자",
    }))
  if (st === "resubmitted")
    rows = rows.map((r) =>
      r.status === "pending" ? { ...r, resubmitted: true } : r
    )
  if (q) {
    const emails = new Map(all.map((a) => [a.id, a.email]))
    rows = rows.filter((r) =>
      dealerMatches(field, q, r, emails.get(r.id) ?? "")
    )
  }
  if (status) rows = rows.filter((r) => r.status === status)
  const dir = sort.startsWith("-") ? -1 : 1
  rows.sort(
    (a, b) =>
      (Date.parse(a.appliedAt) - Date.parse(b.appliedAt)) * dir ||
      a.id.localeCompare(b.id)
  )
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getSignup(
  sql: Sql,
  me: AdminRow,
  id: string,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const [a] = await rowsOf(sql, sql`id = ${id}`)
  if (!a || !isSignup(a)) return signupNotFound(id)
  await record(
    sql,
    actorOf(me),
    "signup.view",
    { type: "account", id: a.id, label: a.company_name },
    "가입 신청을 봄(사업자 정보 · 담당자 연락처)"
  )
  let d = signupDetail(a)
  if (st === "long")
    d = {
      ...d,
      companyName: LONG_COMPANY,
      company: { ...d.company, name: LONG_COMPANY, address: LONG_ADDRESS },
      bizCert: {
        ...d.bizCert,
        name: "사업자등록증_주식회사아주긴이름을가진포장재산업소모품도매유통_2026년10월재발급본_스캔.pdf",
      },
    }
  if (st === "resubmitted" && a.status === "pending")
    d = { ...d, resubmitted: true, previousRejectReason: RESUBMIT_REASON }
  return { status: 200, body: d }
}

const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!
  )

/** 사업자등록증 파일 — 올린 파일이 있으면 그 내용, 없으면(시드) 견본 그림(SVG — 어드민 목과 같은 그림). 열면 감사 기록 */
export async function bizCertFile(
  sql: Sql,
  me: AdminRow,
  id: string
): Promise<
  | Reply
  | { status: 200; file: { data: Buffer; contentType: string; name: string } }
> {
  const [a] = await rowsOf(sql, sql`id = ${id}`)
  if (!a || !isSignup(a)) return signupNotFound(id)
  await record(
    sql,
    actorOf(me),
    "signup.file",
    { type: "account", id: a.id, label: a.company_name },
    "사업자등록증 파일을 열어 봄"
  )
  return certFileOf(sql, a)
}

/** 등록증 파일 — 올린 파일이 있으면 그 내용, 없으면(시드) 견본 그림 */
async function certFileOf(
  sql: Sql,
  a: AccountRow
): Promise<{
  status: 200
  file: { data: Buffer; contentType: string; name: string }
}> {
  if (a.biz_cert_file_id) {
    const [f] = await sql<
      { data: Buffer; content_type: string; name: string }[]
    >`
      select data, content_type, name from uploads where id = ${a.biz_cert_file_id}`
    if (f)
      return {
        status: 200,
        file: { data: f.data, contentType: f.content_type, name: f.name },
      }
  }
  const no = a.biz_no
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 595 842" width="595" height="842" font-family="sans-serif">
<rect width="595" height="842" fill="#fff"/><rect x="24" y="24" width="547" height="794" fill="none" stroke="#999"/>
<text x="297" y="110" font-size="30" text-anchor="middle" font-weight="700">사업자등록증</text>
<text x="297" y="150" font-size="14" text-anchor="middle" fill="#a3201b">목(견본) 파일 — 실제 서류가 아닙니다</text>
<text x="80" y="240" font-size="16">등록번호 : ${no.slice(0, 3)}-${no.slice(3, 5)}-${no.slice(5)}</text>
<text x="80" y="280" font-size="16">상호 : ${esc(a.company_name)}</text>
<text x="80" y="320" font-size="16">대표자 : ${esc(a.ceo)}</text>
<text x="80" y="360" font-size="16">사업장 소재지 : ${esc(a.address)}</text>
</svg>`
  return {
    status: 200,
    file: {
      data: Buffer.from(svg),
      contentType: "image/svg+xml",
      name: "biz-cert.svg",
    },
  }
}

/** POST /admin/signups/{id}/decide — 200 SignupDecided · 404 · 409 SIGNUP_NOT_PENDING · 422(grade · reason) */
export async function decideSignup(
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
    return badRequest(
      "승인이면 { approve: true, grade }, 반려면 { approve: false, reason }을 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  const d = {
    approve: b.approve,
    reason: b.reason,
    grade: b.grade,
    discountRate: b.discountRate,
  }
  if (typeof d.approve !== "boolean")
    return badRequest("approve(true · false)를 보내 주십시오.")
  return remembered(
    sql,
    rules,
    `signup:${id}:${me.id}`,
    key,
    d,
    async (tx) => {
      const [a] = await rowsOf(tx, tx`id = ${id} for update`)
      if (!a) return signupNotFound(id)
      // 거래처가 신청을 취소함(1.10.0 · 정책 ⑬ — 전에는 「이미 반려됐습니다」로 틀린 글이 나갔다)
      if (st === "canceled" || a.status === "withdrawn")
        return problem(
          409,
          "SIGNUP_CANCELED",
          "거래처가 가입 신청을 취소했습니다",
          `${josa(a.company_name, "이/가")} 가입 신청을 취소했습니다. 목록을 새로고침해 주십시오.`
        )
      if (st === "rejected" || a.status !== "pending") {
        const approved = st === "rejected" || a.status === "approved"
        return problem(
          409,
          "SIGNUP_NOT_PENDING",
          "이미 처리된 가입 신청입니다",
          approved
            ? `${josa(a.company_name, "은/는")} 이미 승인돼 거래처가 됐습니다. 다른 창에서 처리했을 수 있습니다. 거래처 화면에서 확인하십시오.`
            : `${josa(a.company_name, "은/는")} 이미 반려됐습니다. 거래처가 고쳐 다시 신청하면 승인 대기로 돌아옵니다.`
        )
      }
      const target = { type: "account", id: a.id, label: a.company_name }
      const now = await nowMs(tx)
      if (d.approve) {
        const grade =
          d.grade === undefined || d.grade === null ? DEFAULT_GRADE : d.grade
        const g = (await grades(tx)).find((x) => x.id === grade)
        if (!g)
          return invalid([
            { field: "grade", message: "등급을 목록에서 선택하십시오." },
          ])
        // 승인 때 할인율(1.10.0 · 7-③) — 없거나 null이면 0. 0원 상품 막이는 가격 조건과 같다
        const rate = d.discountRate ?? 0
        const bad = rateProblem(rate, await loadProducts(tx), new Map())
        if (bad) return invalid([{ field: "discountRate", message: bad }])
        await staff.approveSignup(tx, a, g.id, now)
        if (rate)
          await tx`update accounts set discount_rate = ${rate as number} where id = ${a.id}`
        await record(
          tx,
          actorOf(me),
          "signup.approve",
          target,
          `승인함 — 「${g.name}」 · 판매 가능 상품 전부${rate ? ` · 할인율 ${formatRate(rate as number)}` : ""}`
        )
        return {
          status: 200,
          body: {
            id: a.id,
            status: "approved",
            grade: g.id,
            rejectReason: null,
          },
        }
      }
      const reason = typeof d.reason === "string" ? d.reason.trim() : ""
      if (reason.length < REJECT_REASON_MIN)
        return invalid([
          {
            field: "reason",
            message: `반려 사유를 ${REJECT_REASON_MIN}자 이상 적어 주십시오. 거래처가 가입 상태 화면에서 이 글을 그대로 읽고 고쳐 다시 신청합니다.`,
          },
        ])
      if (reason.length > REJECT_REASON_MAX)
        return invalid([
          {
            field: "reason",
            message: `반려 사유는 ${REJECT_REASON_MAX}자까지입니다. 줄여 주십시오.`,
          },
        ])
      await staff.rejectSignup(tx, a, reason, now)
      await record(
        tx,
        actorOf(me),
        "signup.reject",
        target,
        `반려함 — 사유: ${reason}`
      )
      return {
        status: 200,
        body: {
          id: a.id,
          status: "rejected",
          grade: null,
          rejectReason: reason,
        },
      }
    },
    keyReused()
  )
}

// ── 거래처 · 가격 ──────────────────────────────────────────

const accountNotFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "거래처를 찾을 수 없습니다",
    `${id} 거래처가 없습니다. 승인 전 · 반려된 신청은 가입 신청 화면에 있습니다. 목록에서 다시 찾아 주십시오.`
  )

/** 거래처(승인 · 정지 계정 — 1.10.0)를 도메인 모양으로 — 없거나 승인 전 · 탈퇴면 null */
async function dealer(
  db: Db,
  id: string,
  lock = false
): Promise<Account | null> {
  const a = await loadAccount(db, id, { lock })
  return a && (a.status === "approved" || a.status === "suspended") ? a : null
}

const offerOf = (a: Account) =>
  a.offer.all
    ? { mode: "all", except: [...a.offer.except], categories: [] as string[] }
    : {
        mode: "categories",
        except: [] as string[],
        categories: [...a.offer.categories],
      }

async function summaryOf(db: Db, a: Account, products: Product[]) {
  const [row] = await db<{ grade_id: string | null; name: string | null }[]>`
    select a.grade_id, g.name from accounts a left join grades g on g.id = a.grade_id where a.id = ${a.id}`
  return {
    id: a.id,
    status: a.status === "suspended" ? "suspended" : "approved",
    companyName: a.company.name,
    bizNo: a.company.bizNo,
    managerName: a.manager.name,
    grade: row?.grade_id ?? "",
    gradeName: row?.name ?? "(등급 없음)",
    discountRate: a.discountRate,
    contractPriceCount: a.contractPrices.size,
    offer: offerOf(a),
    offeredCount: products.filter((p) => offered(a, p)).length,
  }
}

async function detailOf(db: Db, a: Account) {
  const products = await loadProducts(db)
  const [tax] = await db<
    {
      tax_info: Record<string, string> | null
      pricing_version: number
      biz_cert_name: string | null
    }[]
  >`select tax_info, pricing_version, biz_cert_name from accounts where id = ${a.id}`
  const orders = await db<
    {
      id: string
      number: string
      status: string
      placed_at: Date
      total: number
    }[]
  >`
    select id, number, status, placed_at, total from orders where account_id = ${a.id}
    order by placed_at desc, length(id) desc, id desc limit 5`
  const t = tax?.tax_info
  return {
    ...(await summaryOf(db, a, products)),
    // 가격 조건 판 번호(1.8.0 라-11) — 가격을 바꿀 때 화면이 본 값으로 expectedPricingVersion에 싣는다
    pricingVersion: tax!.pricing_version,
    // 정지 사유 · 시각(1.10.0 · 8-①) · 등록증 파일 이름(8-③ — 열기는 최고 관리자만)
    suspension: a.suspension,
    bizCert: tax!.biz_cert_name ? { name: tax!.biz_cert_name } : null,
    email: a.email,
    company: { ...a.company },
    manager: { ...a.manager },
    taxInfo: t
      ? {
          companyName: t.companyName,
          bizNo: t.bizNo,
          ceo: t.ceo,
          businessType: t.businessType,
          businessItem: t.businessItem,
          email: t.email,
        }
      : null,
    productCount: products.length,
    affectedByDiscount: products.filter(
      (p) => offered(a, p) && !a.contractPrices.has(p.id)
    ).length,
    recentOrders: orders.map((o) => ({
      id: o.id,
      number: o.number,
      status: o.status,
      placedAt: o.placed_at.toISOString(),
      total: o.total,
    })),
  }
}

export async function listAccounts(
  sql: Sql,
  query: {
    q?: string
    field?: string
    grade?: string
    /** 거래처 상태(1.10.0 — 「정지」 거르기) */
    status?: string
    sort?: string
    page?: number
    size?: number
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, field, grade, status, sort = "companyName" } = query
  const badField = fieldProblem(field, DEALER_SEARCH_FIELDS)
  if (badField) return badRequest(badField)
  if (status !== undefined && status !== "approved" && status !== "suspended")
    return badRequest("상태(status)는 approved · suspended 가운데 하나입니다.")
  const gs = await grades(sql)
  if (grade !== undefined && !gs.some((g) => g.id === grade))
    return badRequest(
      `등급(grade)은 ${gs.map((g) => g.id).join(" · ")} 가운데 하나입니다.`
    )
  if (sort !== "companyName" && sort !== "-companyName")
    return badRequest(
      "정렬(sort)은 companyName · -companyName 가운데 하나입니다."
    )
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 80)
  const products = await loadProducts(sql)
  const ids = await sql<
    { id: string; email: string }[]
  >`select id, email from accounts where status in ('approved', 'suspended')`
  let rows = []
  for (const { id } of ids)
    rows.push(await summaryOf(sql, (await loadAccount(sql, id))!, products))
  if (st === "none" || st === "empty") rows = []
  if (st === "many")
    rows = Array.from({ length: 57 }, (_, i) => {
      const g = gs[i % gs.length]!
      return {
        id: `acc-many-${String(i + 1).padStart(2, "0")}`,
        status: "approved",
        companyName: `견본상사 ${i + 1}`,
        bizNo: `999${String(7700000 + i * 13).padStart(7, "0")}`,
        managerName: `담당${i + 1}`,
        grade: g.id,
        gradeName: g.name,
        discountRate: (i % 5) * 0.025,
        contractPriceCount: i % 7,
        offer: {
          mode: "all",
          except: [] as string[],
          categories: [] as string[],
        },
        offeredCount: products.length,
      }
    })
  if (st === "long")
    rows = rows.map((r) => ({
      ...r,
      companyName: LONG_COMPANY,
      managerName: "아주긴이름의담당자",
    }))
  if (q) {
    const emails = new Map(ids.map((a) => [a.id, a.email]))
    rows = rows.filter((r) =>
      dealerMatches(field, q, r, emails.get(r.id) ?? "")
    )
  }
  if (grade) rows = rows.filter((r) => r.grade === grade)
  if (status) rows = rows.filter((r) => r.status === status)
  const dir = sort.startsWith("-") ? -1 : 1
  rows.sort(
    (a, b) =>
      a.companyName.localeCompare(b.companyName, "ko") * dir ||
      a.id.localeCompare(b.id)
  )
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getAccount(
  sql: Sql,
  me: AdminRow,
  id: string,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const a = await dealer(sql, id)
  if (!a) return accountNotFound(id)
  await record(
    sql,
    actorOf(me),
    "account.view",
    { type: "account", id: a.id, label: a.company.name },
    "거래처를 봄(담당자 연락처 · 세금계산서 정보)"
  )
  const d = await detailOf(sql, a)
  return {
    status: 200,
    body:
      st === "long"
        ? {
            ...d,
            companyName: LONG_COMPANY,
            company: {
              ...d.company,
              name: LONG_COMPANY,
              address: LONG_ADDRESS,
            },
          }
        : d,
  }
}

/** 상품별 가격 보기(AccountPriceFilter) — offered · blocked는 1.12.0까지의 값(판매 중지가 섞인다 · 하위 호환으로 남김) */
const PRICE_FILTERS = [
  "contract",
  "offered",
  "blocked",
  "visible",
  "discontinued",
  "unoffered",
]

/** GET /admin/accounts/{id}/prices — 품번순 · 기본 쪽 크기 50 */
export async function listAccountPrices(
  sql: Sql,
  id: string,
  query: {
    q?: string
    field?: string
    category?: string
    only?: string
    page?: number
    size?: number
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const badField = fieldProblem(query.field, PRODUCT_SEARCH_FIELDS)
  if (badField) return badRequest(badField)
  const a = await dealer(sql, id)
  if (!a) return accountNotFound(id)
  const { q: rawQ, category, only } = query
  if (only !== undefined && !PRICE_FILTERS.includes(only))
    return badRequest(
      `거르기(only)는 ${PRICE_FILTERS.join(" · ")} 가운데 하나입니다.`
    )
  const cats = await sql<
    { id: string; name: string }[]
  >`select id, name from categories order by position`
  if (category !== undefined && !cats.some((c) => c.id === category))
    return badRequest(
      `분류(category)는 ${cats.map((c) => c.id).join(" · ")} 가운데 하나입니다.`
    )
  const pg = paging({ page: query.page, size: query.size ?? 50 })
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 50)
  const catName = new Map(cats.map((c) => [c.id, c.name]))
  const contract = a.contractPrices
  let rows = (await loadProducts(sql))
    .sort((x, y) => x.sku.localeCompare(y.sku))
    .map((p) => ({
      productId: p.id,
      sku: p.sku,
      name: p.name,
      spec: p.spec,
      categoryId: p.categoryId,
      categoryName: catName.get(p.categoryId) ?? p.categoryId,
      pack: { per: p.pack.per, unit: p.pack.unit },
      listPrice: p.listPrice,
      contractPrice: contract.get(p.id) ?? null,
      offered: offered(a, p),
      discontinued: p.discontinued,
      blockedBy: notOfferedBy(a, p),
      price: priceFor(a, p),
      source: contract.has(p.id)
        ? "contract"
        : a.discountRate > 0
          ? "discount"
          : "list",
    }))
  if (q) rows = rows.filter((r) => matches(q, ...productTexts(query.field, r)))
  if (category) rows = rows.filter((r) => r.categoryId === category)
  if (only === "contract") rows = rows.filter((r) => r.contractPrice != null)
  if (only === "offered") rows = rows.filter((r) => r.offered)
  if (only === "blocked") rows = rows.filter((r) => !r.offered)
  // 1.13.0 · 7차 10 — 세 보기는 겹치지 않는다(거래처에 보임 + 판매 중지 + 판매 안 함 = 전체). 보임은 웹 목록과 같은 집합
  if (only === "visible")
    rows = rows.filter((r) => r.offered && !r.discontinued)
  if (only === "discontinued") rows = rows.filter((r) => r.discontinued)
  if (only === "unoffered")
    rows = rows.filter((r) => !r.offered && !r.discontinued)
  return {
    status: 200,
    body: { ...pageOf(rows, page, size), discountRate: a.discountRate },
  }
}

const COMPANY_FIELDS = {
  name: { label: "상호", max: 60, column: "company_name" },
  ceo: { label: "대표자", max: 30, column: "ceo" },
  address: { label: "주소", max: 120, column: "address" },
  phone: { label: "회사 전화", max: 20, column: "phone" },
} as const
type CompanyField = keyof typeof COMPANY_FIELDS
const ELSEWHERE: Record<string, string> = {
  bizNo:
    "사업자등록번호는 바꿀 수 없습니다 — 다른 사업자면 새로 가입합니다(승인 전 오류는 반려 → 다시 신청).",
  manager: "담당자 정보는 거래처가 마이페이지 「회사 정보」에서 고칩니다.",
  email: "로그인 아이디는 바꿀 수 없습니다.",
  taxInfo: "세금계산서 정보는 거래처가 마이페이지에서 적습니다.",
  grade: "등급 · 가격은 POST /admin/accounts/{id}/pricing으로 바꿉니다.",
  discountRate: "등급 · 가격은 POST /admin/accounts/{id}/pricing으로 바꿉니다.",
  offer: "판매 가능 상품은 POST /admin/accounts/{id}/pricing으로 바꿉니다.",
  contractPrices:
    "상품별 공급가는 POST /admin/accounts/{id}/pricing으로 바꿉니다.",
}

/** PATCH /admin/accounts/{id} — 회사 칸 넷(보낸 칸만) + 사유 */
export async function updateAccount(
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
    return badRequest(
      "고칠 칸(name · ceo · address · phone)과 사유(reason)를 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  const other = Object.keys(b).filter(
    (k) => k !== "reason" && !Object.hasOwn(COMPANY_FIELDS, k)
  )
  if (other.length)
    return badRequest(
      other
        .map((k) => ELSEWHERE[k] ?? `${k} 칸은 이 연산에 없습니다.`)
        .filter((x, i, all) => all.indexOf(x) === i)
        .join(" ") +
        " 고칠 수 있는 칸은 상호 · 대표자 · 주소 · 회사 전화입니다."
    )
  const fields = (Object.keys(COMPANY_FIELDS) as CompanyField[]).filter(
    (k) => b[k] !== undefined
  )
  if (!fields.length)
    return badRequest(
      "바꿀 칸이 없습니다. 상호 · 대표자 · 주소 · 회사 전화 가운데 하나 이상을 보내 주십시오."
    )
  return remembered(
    sql,
    rules,
    `account:${id}:${me.id}`,
    key,
    b,
    async (tx) => {
      const a = await dealer(tx, id, true)
      if (!a) return accountNotFound(id)
      const errors: FieldError[] = []
      const next: Partial<Record<CompanyField, string>> = {}
      for (const k of fields) {
        const { label, max } = COMPANY_FIELDS[k]
        const v = b[k]
        const t = typeof v === "string" ? v.trim() : ""
        if (!t)
          errors.push({
            field: k,
            message: `${josa(label, "을/를")} 적어 주십시오.`,
          })
        else if (t.length > max)
          errors.push({
            field: k,
            message: `${josa(label, "은/는")} ${max}자까지입니다. 줄여 주십시오.`,
          })
        else next[k] = t
      }
      const reason = typeof b.reason === "string" ? b.reason.trim() : ""
      if (reason.length < 2 || reason.length > 200)
        errors.push({
          field: "reason",
          message:
            "수정 사유를 2-200자로 적어 주십시오(예: 사업자등록증 재발급본을 메일로 받음). 감사 기록에 남습니다.",
        })
      if (errors.length) return invalid(errors)
      const changed = (Object.keys(next) as CompanyField[]).filter(
        (k) => next[k] !== a.company[k]
      )
      if (changed.length) {
        for (const k of changed)
          await tx`update accounts set ${tx({ [COMPANY_FIELDS[k].column]: next[k]! })} where id = ${a.id}`
        // 모든 칸에 전 → 뒤 값(합본 R30 — 상호 말고는 「바꿈」뿐이라 무엇이 바뀌었는지 기록에 없었다)
        const said = changed.map(
          (k) => `${COMPANY_FIELDS[k].label} ${a.company[k]} → ${next[k]}`
        )
        await record(
          tx,
          actorOf(me),
          "account.update",
          { type: "account", id: a.id, label: next.name ?? a.company.name },
          `${said.join(" · ")} — 사유: ${reason}`
        )
      }
      return { status: 200, body: await detailOf(tx, (await dealer(tx, id))!) }
    },
    keyReused()
  )
}

const RATE_ERR =
  "할인율은 0 이상 1 미만(0.075 = 7.5%) · 소수 넷째 자리(0.01%)까지입니다."

/** 할인율 꼴 · 0원 상품 막이 — 틀리면 칸 오류 글, 맞으면 null. 가격 조건 · 승인 때 할인율(1.10.0 · 7-③)이 같이 쓴다.
 *  할인율로 0원이 되는 상품이 있으면 거절(C01 · 결정 Q11 — 99.99%면 9,999원 이하가 0원 주문이 됐다). 공급가를 정한 상품은 할인율을 안 쓴다 */
function rateProblem(
  rate: unknown,
  products: Product[],
  contract: Map<string, number>
): string | null {
  if (
    typeof rate !== "number" ||
    !Number.isFinite(rate) ||
    rate < 0 ||
    rate >= 1 ||
    Math.abs(rate * 10_000 - Math.round(rate * 10_000)) > 1e-9
  )
    return RATE_ERR
  if (rate === 0) return null
  const off = 10_000 - Math.round(rate * 10_000)
  const zero = products.filter(
    (p) =>
      !p.discontinued &&
      !contract.has(p.id) &&
      Math.floor((p.listPrice * off) / 10_000) < 1
  )
  return zero.length
    ? `이 할인율이면 상품 ${zero.length}개가 0원이 됩니다(예: ${zero[0]!.sku}). 할인율을 낮추거나 그 상품에 공급가를 정해 주십시오.`
    : null
}

/** POST /admin/accounts/{id}/pricing — 등급 · 할인율 · 판매 가능 상품 · 상품별 공급가(보낸 칸만). 이미 들어온 주문은 그대로(R22 — 얼린 줄) */
export async function setAccountPricing(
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
    return badRequest(
      "바꿀 칸(grade · discountRate · offer · contractPrices)을 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  const d = {
    grade: b.grade,
    discountRate: b.discountRate,
    offer: b.offer,
    contractPrices: b.contractPrices,
  }
  if (Object.values(d).every((v) => v === undefined))
    return badRequest(
      "바꿀 칸이 없습니다. grade · discountRate · offer · contractPrices 가운데 하나 이상을 보내 주십시오."
    )
  // 화면이 본 가격 조건 판 번호(1.8.0 라-11 · 결정 12-5 — 어드민 목과 같은 글) — 꼴이 틀리면 400
  const seen = b.expectedPricingVersion
  if (typeof seen !== "number" || !Number.isInteger(seen) || seen < 1)
    return badRequest(
      "화면이 본 가격 조건 판 번호(expectedPricingVersion — 거래처 상세의 pricingVersion)를 함께 보내 주십시오."
    )
  return remembered(
    sql,
    rules,
    `pricing:${id}:${me.id}`,
    key,
    { ...d, expectedPricingVersion: seen },
    async (tx) => {
      // 거래처 줄을 잠그고(for update) 판을 본다 — 같은 판을 본 두 저장이 함께 와도 둘째는 첫째가 끝난 뒤 바뀐 판을 본다(절대 규칙 6)
      const a = await dealer(tx, id, true)
      if (!a) return accountNotFound(id)
      const gs = await grades(tx)
      const [cur] = await tx<
        { grade_id: string | null; pricing_version: number }[]
      >`select grade_id, pricing_version from accounts where id = ${a.id}`
      if (seen !== cur!.pricing_version) {
        const gradeName =
          gs.find((g) => g.id === cur!.grade_id)?.name ?? cur!.grade_id ?? ""
        return problem(
          409,
          "PRICING_CHANGED",
          "다른 곳에서 가격 조건이 바뀌었습니다",
          `이 거래처는 지금 등급 「${gradeName}」 · 할인율 ${formatRate(a.discountRate)}입니다. 화면을 새로 고쳐 지금 조건(판매 상품 · 공급가 포함)을 확인한 뒤 다시 바꾸십시오.`,
          {
            current: {
              pricingVersion: cur!.pricing_version,
              grade: cur!.grade_id ?? "",
              gradeName,
              discountRate: a.discountRate,
            },
          }
        )
      }
      const errors: FieldError[] = []
      const products = await loadProducts(tx)
      const productById = new Map(products.map((p) => [p.id, p]))
      const cats = await tx<{ id: string }[]>`select id from categories`
      const grade =
        d.grade === undefined ? undefined : gs.find((g) => g.id === d.grade)
      if (d.grade !== undefined && !grade)
        errors.push({
          field: "grade",
          message: "등급을 목록에서 선택하십시오.",
        })
      const rate = d.discountRate
      if (rate !== undefined) {
        const bad = rateProblem(rate, products, a.contractPrices)
        if (bad) errors.push({ field: "discountRate", message: bad })
      }
      let nextOffer: Account["offer"] | undefined
      if (d.offer !== undefined) {
        const o = d.offer as {
          mode?: unknown
          except?: unknown
          categories?: unknown
        } | null
        const list = (v: unknown) =>
          Array.isArray(v) && v.every((x) => typeof x === "string")
            ? (v as string[])
            : null
        const ex = list(o?.except)
        const cs = list(o?.categories)
        if (!o || (o.mode !== "all" && o.mode !== "categories") || !ex || !cs)
          errors.push({
            field: "offer",
            message:
              "판매 가능 상품은 { mode: all, except: [상품 id] } 또는 { mode: categories, categories: [분류 id] }로 보내 주십시오.",
          })
        else if (o.mode === "all") {
          const bad = ex.filter((x) => !productById.has(x))
          if (bad.length)
            errors.push({
              field: "offer.except",
              message: `없는 상품입니다: ${bad.join(" · ")}. 목록에서 다시 선택하십시오.`,
            })
          else
            nextOffer = { all: true, except: [...new Set(ex)], categories: [] }
        } else {
          const bad = cs.filter((x) => !cats.some((c) => c.id === x))
          if (!cs.length)
            errors.push({
              field: "offer.categories",
              message:
                "분류를 하나 이상 선택하십시오. 모든 상품을 막으려면 거래처 이용을 멈춰야 합니다(지금 기능 없음).",
            })
          else if (bad.length)
            errors.push({
              field: "offer.categories",
              message: `없는 분류입니다: ${bad.join(" · ")}. 목록에서 다시 선택하십시오.`,
            })
          else
            nextOffer = { all: false, except: [], categories: [...new Set(cs)] }
        }
      }
      const probe: Account = { ...a, offer: nextOffer ?? a.offer }
      const changes: { productId: string; packPrice: number | null }[] = []
      if (d.contractPrices !== undefined) {
        if (!Array.isArray(d.contractPrices))
          errors.push({
            field: "contractPrices",
            message:
              "상품별 공급가는 [{ productId, packPrice }] 목록으로 보내 주십시오.",
          })
        else
          (d.contractPrices as unknown[]).forEach((raw, i) => {
            const c = raw as { productId?: unknown; packPrice?: unknown }
            const p =
              typeof c?.productId === "string"
                ? productById.get(c.productId)
                : undefined
            const field = `contractPrices.${i}`
            if (!p)
              errors.push({
                field,
                message: "없는 상품입니다. 표에서 다시 선택하십시오.",
              })
            else if (
              c.packPrice !== null &&
              !(
                typeof c.packPrice === "number" &&
                Number.isInteger(c.packPrice) &&
                c.packPrice >= 1 &&
                c.packPrice <= MONEY_MAX
              )
            )
              errors.push({
                field,
                message: `${p.name}의 공급가는 1원 이상 ${MONEY_MAX.toLocaleString("ko-KR")}원 이하 정수(묶음 하나 · 부가세 별도)로 넣어 주십시오.`,
              })
            else if (c.packPrice !== null && !offered(probe, p))
              errors.push({
                field,
                message: `${josa(p.name, "은/는")} 이 거래처에 판매하지 않는 상품입니다. 판매 가능 상품에 먼저 넣은 뒤 공급가를 정하십시오.`,
              })
            else
              changes.push({
                productId: p.id,
                packPrice: c.packPrice as number | null,
              })
          })
      }
      if (errors.length) return invalid(errors)
      const said: string[] = []
      if (grade && grade.id !== cur?.grade_id) {
        const from = gs.find((g) => g.id === cur?.grade_id)?.name ?? "없음"
        said.push(`등급 ${from} → ${grade.name}`)
        await tx`update accounts set grade_id = ${grade.id} where id = ${a.id}`
      }
      if (typeof rate === "number" && rate !== a.discountRate) {
        said.push(`할인율 ${formatRate(a.discountRate)} → ${formatRate(rate)}`)
        await tx`update accounts set discount_rate = ${rate} where id = ${a.id}`
      }
      if (nextOffer && !sameOffer(offerOf(a), offerOf(probe))) {
        const n0 = products.filter((p) => offered(a, p)).length
        const n1 = products.filter((p) => offered(probe, p)).length
        await tx`update accounts set offer_all = ${nextOffer.all}, offer_except = ${nextOffer.except},
        offer_categories = ${nextOffer.categories} where id = ${a.id}`
        said.push(`판매 가능 상품 ${n0}개 → ${n1}개`)
      }
      for (const c of changes) {
        const p = productById.get(c.productId)!
        const before = a.contractPrices.get(p.id)
        if (c.packPrice === null) {
          if (before != null) {
            await tx`delete from account_prices where account_id = ${a.id} and product_id = ${p.id}`
            said.push(`${p.sku} 공급가 ${formatWon(before)} → 지움`)
          }
        } else if (before !== c.packPrice) {
          await tx`insert into account_prices (account_id, product_id, pack_price) values (${a.id}, ${p.id}, ${c.packPrice})
          on conflict (account_id, product_id) do update set pack_price = excluded.pack_price`
          said.push(
            `${p.sku} 공급가 ${before == null ? "없음" : formatWon(before)} → ${formatWon(c.packPrice)}`
          )
        }
      }
      // 바뀐 값이 있을 때만 판 +1(같은 값이면 판 그대로 · 감사 기록 없음)
      if (said.length)
        await tx`update accounts set pricing_version = pricing_version + 1 where id = ${a.id}`
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "account.pricing",
          { type: "account", id: a.id, label: a.company.name },
          said.join(" · ")
        )
      return { status: 200, body: await detailOf(tx, (await dealer(tx, id))!) }
    },
    keyReused()
  )
}

// ── 등급 ───────────────────────────────────────────────────

type GradeRow = Awaited<ReturnType<typeof grades>>[number]
const permOf = (g: GradeRow) => ({
  quote: g.can_quote,
  card: g.can_card,
  transfer: g.can_transfer,
})
async function toGrade(db: Db, g: GradeRow) {
  const [n] = await db<
    { n: number }[]
  >`select count(*)::int as n from accounts where status = 'approved' and grade_id = ${g.id}`
  return { id: g.id, name: g.name, permissions: permOf(g), accountCount: n!.n }
}
const gradeNotFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "등급을 찾을 수 없습니다",
    `${id} 등급이 없습니다. 이미 지웠거나 주소가 틀렸을 수 있습니다. 목록에서 다시 선택하십시오.`
  )
const permText = (p: { quote: boolean; card: boolean; transfer: boolean }) =>
  [
    p.quote ? "견적 요청" : null,
    p.card ? "카드" : null,
    p.transfer ? "무통장" : null,
  ]
    .filter(Boolean)
    .join(" · ") || "없음"

function checkGrade(
  b: { name?: unknown; permissions?: unknown },
  creating: boolean,
  all: GradeRow[],
  self?: GradeRow
): {
  errors: FieldError[]
  name?: string
  permissions?: { quote: boolean; card: boolean; transfer: boolean }
} {
  const errors: FieldError[] = []
  let name: string | undefined
  let permissions:
    { quote: boolean; card: boolean; transfer: boolean } | undefined
  if (creating || b.name !== undefined) {
    name = typeof b.name === "string" ? b.name.trim() : ""
    if (!name)
      errors.push({ field: "name", message: "등급 이름을 입력하십시오." })
    else if (name.length > GRADE_NAME_MAX)
      errors.push({
        field: "name",
        message: `등급 이름은 ${GRADE_NAME_MAX}자까지입니다. 줄여 주십시오.`,
      })
    else if (all.some((g) => g.name === name && g.id !== self?.id))
      errors.push({
        field: "name",
        message: `${josa(`「${name}」`, "은/는")} 이미 있는 등급 이름입니다. 다른 이름을 쓰십시오.`,
      })
  }
  if (creating || b.permissions !== undefined) {
    const p = b.permissions as
      Partial<Record<"quote" | "card" | "transfer", unknown>> | null | undefined
    const ok3 =
      !!p &&
      typeof p.quote === "boolean" &&
      typeof p.card === "boolean" &&
      typeof p.transfer === "boolean"
    if (!ok3)
      errors.push({
        field: "permissions",
        message:
          "이용 권한(견적 요청 · 카드 · 무통장)을 하나씩 정해 보내 주십시오.",
      })
    else if (!p.card && !p.transfer)
      errors.push({
        field: "permissions",
        message:
          "결제 수단(카드 · 무통장)을 하나 이상 선택하십시오. 둘 다 없으면 이 등급 거래처가 주문할 수 없습니다.",
      })
    else
      permissions = {
        quote: p.quote as boolean,
        card: p.card as boolean,
        transfer: p.transfer as boolean,
      }
  }
  return { errors, name, permissions }
}

export async function listGrades(sql: Sql, st: BizState): Promise<Reply> {
  if (st === "error") return failure()
  const rows = []
  for (const g of await grades(sql)) rows.push(await toGrade(sql, g))
  return {
    status: 200,
    body:
      st === "long"
        ? rows.map((g, i) =>
            i === 1 ? { ...g, name: "아주긴이름의특별우대등급시험" } : g
          )
        : rows,
  }
}

export async function createGrade(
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
      "등급 더하기는 Idempotency-Key 머리글이 있어야 합니다. 화면을 새로 고친 뒤 다시 시도해 주십시오."
    )
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("등급(name · permissions)을 JSON 객체로 보내 주십시오.")
  const b = body as Record<string, unknown>
  const d = { name: b.name, permissions: b.permissions }
  return remembered(
    sql,
    rules,
    `grade:new:${me.id}`,
    key,
    d,
    async (tx: TransactionSql) => {
      await tx`lock table grades in share row exclusive mode`
      const all = await grades(tx)
      const c = checkGrade(d, true, all)
      if (c.errors.length) return invalid(c.errors)
      let n = all.length + 1
      while (all.some((g) => g.id === `G${n}`)) n++
      const id = `G${n}`
      await tx`insert into grades (id, name, can_quote, can_card, can_transfer, position)
      values (${id}, ${c.name!}, ${c.permissions!.quote}, ${c.permissions!.card}, ${c.permissions!.transfer},
        ${Math.max(0, ...all.map((g) => g.position)) + 1})`
      await record(
        tx,
        actorOf(me),
        "grade.create",
        { type: "grade", id, label: c.name! },
        `등급을 더함 — 이용 권한 ${permText(c.permissions!)}`
      )
      const g = (await grades(tx)).find((x) => x.id === id)!
      return { status: 201, body: await toGrade(tx, g) }
    },
    keyReused()
  )
}

export async function updateGrade(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "바꿀 칸(name · permissions)을 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  const d = { name: b.name, permissions: b.permissions }
  if (d.name === undefined && d.permissions === undefined)
    return badRequest(
      "바꿀 칸이 없습니다. name · permissions 가운데 하나 이상을 보내 주십시오."
    )
  return remembered(
    sql,
    rules,
    `grade:${id}:${me.id}`,
    key,
    d,
    async (tx) => {
      await tx`lock table grades in share row exclusive mode`
      const all = await grades(tx)
      const g = all.find((x) => x.id === id)
      if (!g) return gradeNotFound(id)
      const c = checkGrade(d, false, all, g)
      if (c.errors.length) return invalid(c.errors)
      const said: string[] = []
      let label = g.name
      if (c.name !== undefined && c.name !== g.name) {
        said.push(`이름 「${g.name}」 → 「${c.name}」`)
        label = c.name
        await tx`update grades set name = ${c.name} where id = ${id}`
      }
      if (
        c.permissions &&
        JSON.stringify(c.permissions) !== JSON.stringify(permOf(g))
      ) {
        said.push(
          `이용 권한 ${permText(permOf(g))} → ${permText(c.permissions)}`
        )
        await tx`update grades set can_quote = ${c.permissions.quote}, can_card = ${c.permissions.card}, can_transfer = ${c.permissions.transfer} where id = ${id}`
      }
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "grade.update",
          { type: "grade", id, label },
          said.join(" · ")
        )
      return {
        status: 200,
        body: await toGrade(
          tx,
          (await grades(tx)).find((x) => x.id === id)!
        ),
      }
    },
    keyReused()
  )
}

/** DELETE /admin/grades/{id} — 204 · 404 · 409 GRADE_IN_USE · GRADE_DEFAULT. 승인 대기 · 반려 계정에 남은 등급도 센다 */
export async function deleteGrade(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `grade-del:${id}:${me.id}`,
    key,
    null,
    async (tx) => {
      await tx`lock table grades in share row exclusive mode`
      const g = (await grades(tx)).find((x) => x.id === id)
      if (!g) return gradeNotFound(id)
      const [n] = await tx<
        { n: number }[]
      >`select count(*)::int as n from accounts where grade_id = ${g.id}`
      const count = n!.n
      if (g.id === DEFAULT_GRADE)
        return problem(
          409,
          "GRADE_DEFAULT",
          "기본 등급은 지울 수 없습니다",
          `${josa(`「${g.name}」`, "은/는")} 가입을 승인할 때 등급을 고르지 않으면 붙는 기본 등급입니다. 이름 · 이용 권한은 고칠 수 있습니다.`,
          { count }
        )
      if (count)
        return problem(
          409,
          "GRADE_IN_USE",
          "거래처가 있는 등급은 지울 수 없습니다",
          `「${g.name}」 등급인 거래처가 ${count}곳 있습니다. 그 거래처들의 등급을 먼저 바꾼 뒤 지우십시오.`,
          { count }
        )
      await tx`delete from grades where id = ${g.id}`
      await record(
        tx,
        actorOf(me),
        "grade.delete",
        { type: "grade", id: g.id, label: g.name },
        "등급을 지움"
      )
      return { status: 204, body: null }
    },
    keyReused()
  )
}

// ── 정지 · 해제 · 등록증(1.10.0 · 8-① · 8-③) ──────────────────

const SUSPEND_REASON = { min: 2, max: 200 } as const

/** POST /admin/accounts/{id}/suspend — 최고 관리자만(결정 ①) · 사유 2-200자 · 정지 순간 그 거래처의 세션을 모두 지운다 · 진행 중 주문은 그대로(결정 ②) · 메일 없음(구현 판단 ①) */
export async function suspendAccount(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!can(me.role, "suspend_account")) return forbidden("suspend_account")
  const reason =
    typeof (body as { reason?: unknown } | null)?.reason === "string"
      ? (body as { reason: string }).reason.trim()
      : null
  if (reason === null) return badRequest("정지 사유(reason)를 보내 주십시오.")
  if (reason.length < SUSPEND_REASON.min || reason.length > SUSPEND_REASON.max)
    return invalid([
      {
        field: "reason",
        message: `정지 사유를 ${SUSPEND_REASON.min}-${SUSPEND_REASON.max}자로 적어 주십시오. 거래처 상세 머리와 감사 기록에 남습니다.`,
      },
    ])
  return remembered(
    sql,
    rules,
    `suspend:${id}:${me.id}`,
    key,
    { reason },
    async (tx) => {
      const a = await dealer(tx, id, true)
      if (!a) return accountNotFound(id)
      if (a.status === "suspended")
        return problem(
          409,
          "ALREADY_SUSPENDED",
          "이미 정지된 거래처입니다",
          `${josa(a.company.name, "은/는")} 이미 정지돼 있습니다. 다른 창에서 처리했을 수 있습니다. 새로고침해 주십시오.`,
          { accountStatus: "suspended" }
        )
      const now = await nowMs(tx)
      await tx`update accounts set status = 'suspended', suspend_reason = ${reason},
        suspended_at = ${new Date(now)} where id = ${a.id}`
      await dropSessions(tx, a.id)
      await record(
        tx,
        actorOf(me),
        "account.suspend",
        { type: "account", id: a.id, label: a.company.name },
        `거래처 정지 — 사유: ${reason}`
      )
      return {
        status: 200,
        body: await detailOf(tx, (await dealer(tx, id))!),
      }
    },
    keyReused()
  )
}

/** POST /admin/accounts/{id}/resume — 최고 관리자만 · 정지가 아니면 409 NOT_SUSPENDED */
export async function resumeAccount(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null
): Promise<Reply> {
  if (!can(me.role, "suspend_account")) return forbidden("suspend_account")
  return remembered(
    sql,
    rules,
    `resume:${id}:${me.id}`,
    key,
    {},
    async (tx) => {
      const a = await dealer(tx, id, true)
      if (!a) return accountNotFound(id)
      if (a.status !== "suspended")
        return problem(
          409,
          "NOT_SUSPENDED",
          "정지된 거래처가 아닙니다",
          `${josa(a.company.name, "은/는")} 지금 거래 중입니다. 다른 창에서 이미 정지 해제되었을 수 있습니다. 새로고침해 주십시오.`,
          { accountStatus: "approved" }
        )
      await tx`update accounts set status = 'approved', suspend_reason = null, suspended_at = null where id = ${a.id}`
      await record(
        tx,
        actorOf(me),
        "account.resume",
        { type: "account", id: a.id, label: a.company.name },
        "거래처 정지를 풂"
      )
      return {
        status: 200,
        body: await detailOf(tx, (await dealer(tx, id))!),
      }
    },
    keyReused()
  )
}

/** GET /admin/accounts/{id}/biz-cert — 최고 관리자만(8-③) · 승인 · 정지 거래처 · 감사 기록 account.biz_cert */
export async function accountBizCertFile(
  sql: Sql,
  me: AdminRow,
  id: string
): Promise<
  | Reply
  | { status: 200; file: { data: Buffer; contentType: string; name: string } }
> {
  if (!can(me.role, "biz_cert")) return forbidden("biz_cert")
  const [a] = await rowsOf(sql, sql`id = ${id}`)
  if (!a || (a.status !== "approved" && a.status !== "suspended"))
    return accountNotFound(id)
  await record(
    sql,
    actorOf(me),
    "account.biz_cert",
    { type: "account", id: a.id, label: a.company_name },
    "승인된 거래처의 사업자등록증 파일을 열어 봄"
  )
  return certFileOf(sql, a)
}

/** 등록증 교체 파일 상한 — 데모 배포처(Vercel 함수) 요청 본문 4.5MB 고정(공식 문서 — 6차 고침 12와 같은 근거) 아래 */
export const BIZ_CERT_MAX = 4 * 1_048_576

/** PUT /admin/accounts/{id}/biz-cert — 사업자등록증 교체(1.11.0 · 아). 최고 관리자만(라우트 biz_cert) · 승인 · 정지 거래처 ·
 *  올리기와 바꾸기를 한 트랜잭션 · 옛 파일은 지우지 않음(uploads 줄 · 감사에 이름 · id) · 감사 account.biz_cert_replace */
export async function replaceBizCert(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  form: FormData | null,
  key: string | null
): Promise<Reply> {
  if (!form)
    return badRequest(
      "사업자등록증 파일(file)과 수정 사유(reason)를 multipart로 보내 주십시오."
    )
  const f = form.get("file")
  const r = form.get("reason")
  const file = f instanceof File ? f : null
  const data = file ? Buffer.from(await file.arrayBuffer()) : null
  const type = data?.length ? sniffImage(data) : null
  const reason = typeof r === "string" ? r.trim() : ""
  const errors: FieldError[] = []
  if (!file || !data?.length)
    errors.push({
      field: "file",
      message: "사업자등록증 파일(JPG · PNG)을 선택해 주십시오.",
    })
  else if (data.length > BIZ_CERT_MAX)
    errors.push({
      field: "file",
      message: "파일이 4MB를 넘습니다. 크기를 줄여 다시 올려 주십시오.",
    })
  else if (!type)
    errors.push({
      field: "file",
      message:
        "JPG · PNG 사진만 올릴 수 있습니다. 사진 파일을 선택해 다시 올려 주십시오.",
    })
  if (reason.length < 2 || reason.length > 200)
    errors.push({
      field: "reason",
      message:
        "수정 사유를 2-200자로 적어 주십시오(예: 사업자등록증 재발급본을 메일로 받음). 감사 기록에 남습니다.",
    })
  if (errors.length || !file || !data || !type) return invalid(errors)
  return remembered(
    sql,
    rules,
    `biz-cert:${id}:${me.id}`,
    key,
    {
      name: file.name,
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      reason,
    },
    async (tx) => {
      const a = await dealer(tx, id, true)
      if (!a) return accountNotFound(id)
      const [old] = await tx<
        { biz_cert_file_id: string | null; biz_cert_name: string | null }[]
      >`select biz_cert_file_id, biz_cert_name from accounts where id = ${id}`
      // 무작위 id — 가입 올리기와 같은 꼴(차례 번호면 남의 등록증 id를 짐작할 수 있다 — 합본 D19)
      const upId = `up-${randomBytes(12).toString("base64url")}`
      await tx`insert into uploads (id, name, size, content_type, data)
        values (${upId}, ${file.name}, ${data.length}, ${type}, ${data})`
      await tx`update accounts set biz_cert_file_id = ${upId}, biz_cert_name = ${file.name},
        biz_cert_size = ${data.length}, biz_cert_type = ${type} where id = ${id}`
      await record(
        tx,
        actorOf(me),
        "account.biz_cert_replace",
        { type: "account", id: a.id, label: a.company.name },
        `사업자등록증 ${old?.biz_cert_name ?? "(없음)"}(${old?.biz_cert_file_id ?? "-"}) → ${file.name}(${upId}) — 사유: ${reason}`
      )
      return { status: 200, body: await detailOf(tx, (await dealer(tx, id))!) }
    },
    keyReused()
  )
}

/** GET /admin/accounts/{id}/pricing/impact — 판매 상품 방식 · 판매 제한을 바꾸면 걸리는 수(1.10.0 · 정책 ⑰ · 마-21 · 라-14) · 읽기만 · 운영자도 */
export async function pricingImpact(
  sql: Sql,
  id: string,
  query: { mode?: string; except?: string[]; categories?: string[] }
): Promise<Reply> {
  const { mode } = query
  if (mode !== "all" && mode !== "categories")
    return badRequest("방식(mode)은 all · categories 가운데 하나입니다.")
  const except = query.except ?? []
  if (except.length > 200)
    return badRequest("뺄 상품(except)은 200개까지입니다.")
  const a = await dealer(sql, id)
  if (!a) return accountNotFound(id)
  const probe: Account = {
    ...a,
    offer: {
      all: mode === "all",
      except: mode === "all" ? except : [],
      categories: mode === "categories" ? (query.categories ?? []) : [],
    },
  }
  const products = await loadProducts(sql)
  const lost = products
    .filter((p) => offered(a, p) && !offered(probe, p))
    .map((p) => p.id)
  // 지워지는 판매 제한 — 전체 → 고른 분류면 지금 뺀 상품 전부 · 전체 그대로면 목록에서 빠지는 것
  const restrictionsDropped = a.offer.all
    ? mode === "categories"
      ? a.offer.except.length
      : a.offer.except.filter((x) => !except.includes(x)).length
    : 0
  const [c] = await sql<
    { cart: number; basket: number; quotes: number }[]
  >`select
      (select count(*)::int from cart_lines where account_id = ${a.id} and product_id = any(${lost})) as cart,
      (select count(*)::int from quote_basket_lines where account_id = ${a.id} and product_id = any(${lost})) as basket,
      (select count(distinct q.id)::int from quotes q join quote_lines l on l.quote_id = q.id
         where q.account_id = ${a.id} and q.status in ('requested', 'offered') and l.product_id = any(${lost})) as quotes`
  return {
    status: 200,
    body: {
      restrictionsDropped,
      cartLines: c!.cart,
      basketLines: c!.basket,
      openQuotes: c!.quotes,
      // 바꾼 뒤 판매 가능 상품 수(1.11.0 · 자 — 공개 대상 「고른 거래처만」까지 · AccountSummary.offeredCount와 같은 셈)
      offeredCount: products.filter((p) => offered(probe, p)).length,
    },
  }
}
