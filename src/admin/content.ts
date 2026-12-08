// 어드민 고객 지원 · 콘텐츠(M09 · M10) — 문의 답변 · 공지 · FAQ · 배너. 어드민 레포의 목(lib/mock/content.ts)과 같은 판정 · 문구 · 감사 기록
// 표는 사용자 웹과 같다(inquiries · notices · faqs · banners) — 어드민에서 바꾼 것이 거래처 화면에 바로(목에서는 이어지지 않던 것)
// 답변은 보낸 뒤에도 고칠 수 있고 고친 때가 남는다(MQ12 — 거래처는 「답변을 고쳤어요」) · 배너 노출 · 순서는 어드민만의 칸(MA16)
import type { Sql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { remembered } from "../idempotency.ts"
import type { Reply } from "../reply.ts"
import { hasText } from "../search.ts"
import type { Db } from "../shop/data.ts"
import { type BizState, LONG_COMPANY, failure, josa } from "./biz.ts"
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

const LONG_TITLE =
  "아주 긴 제목이 목록과 머리를 깨지 않는지 보는 글입니다 — 줄바꿈과 말줄임이 제자리에 있어야 합니다"
const LONG_BODY = "아주 긴 본문이 화면을 깨지 않는지 보는 글입니다. ".repeat(20)
const TEXT_LIMITS = {
  answer: [2, 2000],
  noticeTitle: [2, 80],
  noticeBody: [2, 5000],
  faqCategory: [1, 20],
  faqQuestion: [2, 120],
  faqAnswer: [2, 2000],
  bannerTitle: [2, 40],
  bannerSub: [0, 60],
  bannerHref: [2, 200],
} as const
// 역슬래시는 받지 않는다 — 브라우저가 /\evil을 //evil(다른 사이트)로 읽는다(합본 R25)
const isSiteHref = (v: string) => /^\/(?!\/)[^\s\\]*$/.test(v)

const notFound = (what: string, id: string) =>
  problem(
    404,
    "NOT_FOUND",
    `${josa(what, "을/를")} 찾을 수 없습니다`,
    `${id} ${josa(what, "이/가")} 없습니다. 주소가 틀렸을 수 있습니다. 목록에서 다시 찾아 주십시오.`
  )
const keyRequired = (what: string) =>
  problem(
    400,
    "IDEMPOTENCY_KEY_REQUIRED",
    "요청 키가 없습니다",
    `${what}는 Idempotency-Key 머리글이 있어야 합니다. 화면을 새로 고친 뒤 다시 시도해 주십시오.`
  )
/** 새 id — 접두 + 가장 큰 번호 + 1(지운 번호를 다시 쓰지 않게) */
const nextId = (prefix: string, ids: string[]) => {
  const n = Math.max(0, ...ids.map((x) => Number(x.replace(/^\D+/, "")) || 0))
  return `${prefix}${String(n + 1).padStart(2, "0")}`
}

function text(
  errors: FieldError[],
  field: string,
  label: string,
  v: unknown,
  [min, max]: readonly [number, number]
): string | undefined {
  const t = typeof v === "string" ? v.trim() : null
  if (t === null || t.length < min) {
    errors.push({
      field,
      message:
        min <= 1
          ? `${josa(label, "을/를")} 입력하십시오.`
          : `${josa(label, "은/는")} ${min}자 이상 적어 주십시오.`,
    })
    return
  }
  if (t.length > max) {
    errors.push({
      field,
      message: `${josa(label, "은/는")} ${max}자까지입니다. 줄여 주십시오.`,
    })
    return
  }
  return t
}
function positionOf(
  n: number,
  raw: unknown,
  errors: FieldError[]
): number | undefined {
  if (raw === undefined) return
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > n) {
    errors.push({ field: "position", message: `자리는 1부터 ${n}까지입니다.` })
    return
  }
  return raw
}
/** 차례 표(faqs · banners)를 order대로 다시 매긴다 */
async function renumber(db: Db, table: "faqs" | "banners", order: string[]) {
  for (const [i, id] of order.entries())
    if (table === "faqs")
      await db`update faqs set position = ${i + 1} where id = ${id}`
    else await db`update banners set position = ${i + 1} where id = ${id}`
}

// ── 문의 ───────────────────────────────────────────────────

type InquiryRow = {
  id: string
  account_id: string
  subject: string
  body: string
  product_id: string | null
  order_id: string | null
  created_at: Date
  answer: string | null
  answered_at: Date | null
  answer_edited_at: Date | null
  company_name: string | null
  sku: string | null
  product_name: string | null
  order_number: string | null
}
const iso = (d: Date | null) => (d ? d.toISOString() : null)
const inquiries = (db: Db, id?: string) => db<InquiryRow[]>`
  select q.*, a.company_name, p.sku, p.name as product_name, o.number as order_number
  from inquiries q left join accounts a on a.id = q.account_id left join products p on p.id = q.product_id
  left join orders o on o.id = q.order_id
  ${id ? db`where q.id = ${id}` : db``}`
const inquiryOf = (q: InquiryRow) => ({
  id: q.id,
  subject: q.subject,
  body: q.body,
  productId: q.product_id,
  orderId: q.order_id,
  status: q.answer ? "answered" : "waiting",
  answer: q.answer,
  createdAt: q.created_at.toISOString(),
  answeredAt: iso(q.answered_at),
  answerEditedAt: iso(q.answer_edited_at),
  accountId: q.account_id,
  companyName: q.company_name ?? q.account_id,
  product:
    q.product_id && q.sku
      ? { id: q.product_id, sku: q.sku, name: q.product_name ?? "" }
      : null,
  order:
    q.order_id && q.order_number
      ? { id: q.order_id, number: q.order_number }
      : null,
})

export async function listInquiries(
  sql: Sql,
  query: {
    q?: string
    status?: string
    sort?: string
    page?: number
    size?: number
  },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { q: rawQ, status, sort = "todo" } = query
  if (status !== undefined && status !== "waiting" && status !== "answered")
    return badRequest("상태(status)는 waiting · answered 가운데 하나입니다.")
  if (sort !== "todo" && sort !== "-createdAt")
    return badRequest("정렬(sort)은 todo · -createdAt 가운데 하나입니다.")
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (rawQ ?? "").trim().toLowerCase().slice(0, 80)
  let rows = (await inquiries(sql))
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
    .map(inquiryOf)
  if (st === "none" || st === "empty") rows = []
  if (st === "many") {
    const base = rows
    rows = Array.from({ length: 45 }, (_, i) => ({
      ...base[i % base.length]!,
      id: `iz-${i + 1}`,
      createdAt: new Date(Date.now() - i * 7_200_000).toISOString(),
    }))
  }
  if (st === "long")
    rows = rows.map((r) => ({
      ...r,
      subject: LONG_TITLE,
      companyName: LONG_COMPANY,
    }))
  if (q) rows = rows.filter((r) => hasText(q, r.subject, r.companyName))
  if (status) rows = rows.filter((r) => r.status === status)
  const at = (r: { createdAt: string }) => Date.parse(r.createdAt)
  rows.sort((a, b) =>
    sort === "-createdAt"
      ? at(b) - at(a)
      : Number(a.status === "answered") - Number(b.status === "answered") ||
        (a.status === "waiting" ? at(a) - at(b) : at(b) - at(a))
  )
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getInquiry(
  sql: Sql,
  id: string,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const [q] = await inquiries(sql, id)
  if (!q) return notFound("문의", id)
  const d = inquiryOf(q)
  return {
    status: 200,
    body:
      st === "long"
        ? {
            ...d,
            subject: LONG_TITLE,
            body: LONG_BODY,
            companyName: LONG_COMPANY,
          }
        : d,
  }
}

export async function answerInquiry(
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
    return badRequest("답변(answer)을 JSON 객체로 보내 주십시오.")
  const b = body as { answer?: unknown }
  return remembered(
    sql,
    rules,
    `inquiry-answer:${id}:${me.id}`,
    key,
    b,
    async (tx) => {
      const [q] = await tx<
        { subject: string; answer: string | null }[]
      >`select subject, answer from inquiries where id = ${id} for update`
      if (!q) return notFound("문의", id)
      const errors: FieldError[] = []
      const t = text(errors, "answer", "답변", b.answer, TEXT_LIMITS.answer)
      if (t === undefined) return invalid(errors)
      if (t !== q.answer) {
        const first = q.answer === null
        if (first)
          await tx`update inquiries set answer = ${t}, answered_at = ${new Date()} where id = ${id}`
        else
          await tx`update inquiries set answer = ${t}, answer_edited_at = ${new Date()} where id = ${id}`
        await record(
          tx,
          actorOf(me),
          "inquiry.answer",
          { type: "inquiry", id, label: q.subject },
          first ? "답변을 씀" : "답변을 고침"
        )
      }
      const [after] = await inquiries(tx, id)
      return { status: 200, body: inquiryOf(after!) }
    },
    keyReused()
  )
}

// ── 공지 ───────────────────────────────────────────────────

type NoticeRow = {
  id: string
  title: string
  body: string
  published_at: Date
  pinned: boolean
}
const noticeOf = (n: NoticeRow) => ({
  id: n.id,
  title: n.title,
  body: n.body,
  publishedAt: n.published_at.toISOString(),
  pinned: n.pinned,
})

export async function listNotices(
  sql: Sql,
  query: { q?: string; page?: number; size?: number },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const pg = paging(query)
  if (typeof pg === "string") return badRequest(pg)
  const [page, size] = pg
  const q = (query.q ?? "").trim().toLowerCase().slice(0, 80)
  let rows = (
    await sql<
      NoticeRow[]
    >`select * from notices order by pinned desc, published_at desc, id`
  ).map(noticeOf)
  if (st === "none" || st === "empty") rows = []
  if (st === "long")
    rows = rows.map((r, i) => (i % 2 === 0 ? { ...r, title: LONG_TITLE } : r))
  if (q) rows = rows.filter((r) => hasText(q, r.title, r.body))
  return { status: 200, body: pageOf(rows, page, size) }
}

export async function getNotice(sql: Sql, id: string): Promise<Reply> {
  const [n] = await sql<NoticeRow[]>`select * from notices where id = ${id}`
  return n ? { status: 200, body: noticeOf(n) } : notFound("공지", id)
}

function checkNotice(b: Record<string, unknown>, creating: boolean) {
  const errors: FieldError[] = []
  const next: { title?: string; body?: string; pinned?: boolean } = {}
  if (creating || b.title !== undefined)
    next.title = text(errors, "title", "제목", b.title, TEXT_LIMITS.noticeTitle)
  if (creating || b.body !== undefined)
    next.body = text(errors, "body", "본문", b.body, TEXT_LIMITS.noticeBody)
  if (creating || b.pinned !== undefined) {
    if (typeof b.pinned !== "boolean")
      errors.push({
        field: "pinned",
        message: "고정은 켜기 · 끄기(true · false)로 보내 주십시오.",
      })
    else next.pinned = b.pinned
  }
  return { errors, next }
}

export async function createNotice(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!key) return keyRequired("공지 쓰기")
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "공지(title · body · pinned)를 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  return remembered(
    sql,
    rules,
    `notice:new:${me.id}`,
    key,
    b,
    async (tx) => {
      const c = checkNotice(b, true)
      if (c.errors.length) return invalid(c.errors)
      await tx`lock table notices in share row exclusive mode`
      const id = nextId(
        "nt-",
        (await tx<{ id: string }[]>`select id from notices`).map((x) => x.id)
      )
      const [n] = await tx<
        NoticeRow[]
      >`insert into notices (id, title, body, published_at, pinned)
      values (${id}, ${c.next.title!}, ${c.next.body!}, ${new Date()}, ${c.next.pinned!}) returning *`
      await record(
        tx,
        actorOf(me),
        "notice.create",
        { type: "notice", id, label: n!.title },
        n!.pinned ? "공지를 씀 — 맨 위 고정" : "공지를 씀"
      )
      return { status: 201, body: noticeOf(n!) }
    },
    keyReused()
  )
}

export async function updateNotice(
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
      "바꿀 칸(title · body · pinned)을 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  if (b.title === undefined && b.body === undefined && b.pinned === undefined)
    return badRequest("바꿀 칸이 없습니다.")
  return remembered(
    sql,
    rules,
    `notice:${id}:${me.id}`,
    key,
    b,
    async (tx) => {
      const [n] = await tx<
        NoticeRow[]
      >`select * from notices where id = ${id} for update`
      if (!n) return notFound("공지", id)
      const c = checkNotice(b, false)
      if (c.errors.length) return invalid(c.errors)
      const said: string[] = []
      if (c.next.title !== undefined && c.next.title !== n.title)
        said.push(`제목 「${n.title}」 → 「${c.next.title}」`)
      if (c.next.body !== undefined && c.next.body !== n.body)
        said.push("본문을 고침")
      if (c.next.pinned !== undefined && c.next.pinned !== n.pinned)
        said.push(c.next.pinned ? "맨 위 고정" : "고정 풂")
      const [after] = await tx<
        NoticeRow[]
      >`update notices set title = ${c.next.title ?? n.title}, body = ${c.next.body ?? n.body},
      pinned = ${c.next.pinned ?? n.pinned} where id = ${id} returning *`
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "notice.update",
          { type: "notice", id, label: after!.title },
          said.join(" · ")
        )
      return { status: 200, body: noticeOf(after!) }
    },
    keyReused()
  )
}

export async function deleteNotice(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `notice-del:${id}:${me.id}`,
    key,
    null,
    async (tx) => {
      const [n] = await tx<
        NoticeRow[]
      >`delete from notices where id = ${id} returning *`
      if (!n) return notFound("공지", id)
      await record(
        tx,
        actorOf(me),
        "notice.delete",
        { type: "notice", id, label: n.title },
        "공지를 지움"
      )
      return { status: 204, body: null }
    },
    keyReused()
  )
}

// ── FAQ ────────────────────────────────────────────────────

type FaqRow = {
  id: string
  category: string
  question: string
  answer: string
  position: number
}
const faqOf = (f: FaqRow) => ({
  id: f.id,
  category: f.category,
  question: f.question,
  answer: f.answer,
})
const faqs = (db: Db) => db<FaqRow[]>`select * from faqs order by position, id`

export async function listFaqs(sql: Sql, st: BizState): Promise<Reply> {
  if (st === "error") return failure()
  if (st === "empty") return { status: 200, body: [] }
  const rows = (await faqs(sql)).map(faqOf)
  return {
    status: 200,
    body:
      st === "long"
        ? rows.map((r, i) =>
            i === 0 ? { ...r, question: LONG_TITLE, answer: LONG_BODY } : r
          )
        : rows,
  }
}

function checkFaq(b: Record<string, unknown>, creating: boolean) {
  const errors: FieldError[] = []
  const next: { category?: string; question?: string; answer?: string } = {}
  if (creating || b.category !== undefined)
    next.category = text(
      errors,
      "category",
      "분류",
      b.category,
      TEXT_LIMITS.faqCategory
    )
  if (creating || b.question !== undefined)
    next.question = text(
      errors,
      "question",
      "질문",
      b.question,
      TEXT_LIMITS.faqQuestion
    )
  if (creating || b.answer !== undefined)
    next.answer = text(
      errors,
      "answer",
      "답변",
      b.answer,
      TEXT_LIMITS.faqAnswer
    )
  return { errors, next }
}

export async function createFaq(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!key) return keyRequired("FAQ 더하기")
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "FAQ(category · question · answer)를 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  return remembered(
    sql,
    rules,
    `faq:new:${me.id}`,
    key,
    b,
    async (tx) => {
      const c = checkFaq(b, true)
      if (c.errors.length) return invalid(c.errors)
      await tx`lock table faqs in share row exclusive mode`
      const all = await faqs(tx)
      const f = {
        id: nextId(
          "fq-",
          all.map((x) => x.id)
        ),
        category: c.next.category!,
        question: c.next.question!,
        answer: c.next.answer!,
        position: Math.max(0, ...all.map((x) => x.position)) + 1,
      }
      await tx`insert into faqs ${tx(f)}`
      await record(
        tx,
        actorOf(me),
        "faq.create",
        { type: "faq", id: f.id, label: f.question },
        `FAQ를 더함 — 분류 ${f.category}`
      )
      return { status: 201, body: faqOf(f) }
    },
    keyReused()
  )
}

export async function updateFaq(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "바꿀 칸(category · question · answer · position)을 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  if (
    ["category", "question", "answer", "position"].every(
      (k) => b[k] === undefined
    )
  )
    return badRequest("바꿀 칸이 없습니다.")
  return remembered(
    sql,
    rules,
    `faq:${id}:${me.id}`,
    key,
    b,
    async (tx) => {
      await tx`lock table faqs in share row exclusive mode`
      const all = await faqs(tx)
      const f = all.find((x) => x.id === id)
      if (!f) return notFound("FAQ", id)
      const c = checkFaq(b, false)
      const to = positionOf(all.length, b.position, c.errors)
      if (c.errors.length) return invalid(c.errors)
      const said: string[] = []
      if (c.next.category !== undefined && c.next.category !== f.category)
        said.push(`분류 ${f.category} → ${c.next.category}`)
      if (c.next.question !== undefined && c.next.question !== f.question)
        said.push("질문을 고침")
      if (c.next.answer !== undefined && c.next.answer !== f.answer)
        said.push("답변을 고침")
      const next = {
        ...f,
        ...Object.fromEntries(
          Object.entries(c.next).filter(([, v]) => v !== undefined)
        ),
      } as FaqRow
      await tx`update faqs set category = ${next.category}, question = ${next.question}, answer = ${next.answer} where id = ${id}`
      if (to !== undefined) {
        const order = all.map((x) => x.id)
        const from = order.indexOf(id) + 1
        if (from !== to) {
          order.splice(from - 1, 1)
          order.splice(to - 1, 0, id)
          await renumber(tx, "faqs", order)
          said.push(`자리 ${from} → ${to}`)
        }
      }
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "faq.update",
          { type: "faq", id, label: next.question },
          said.join(" · ")
        )
      return { status: 200, body: faqOf(next) }
    },
    keyReused()
  )
}

export async function deleteFaq(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `faq-del:${id}:${me.id}`,
    key,
    null,
    async (tx) => {
      const [f] = await tx<
        FaqRow[]
      >`delete from faqs where id = ${id} returning *`
      if (!f) return notFound("FAQ", id)
      await record(
        tx,
        actorOf(me),
        "faq.delete",
        { type: "faq", id, label: f.question },
        "FAQ를 지움"
      )
      return { status: 204, body: null }
    },
    keyReused()
  )
}

// ── 배너 ───────────────────────────────────────────────────

type BannerRow = {
  id: string
  title: string
  sub: string | null
  href: string
  visible: boolean
  position: number
}
const bannerOf = (b: BannerRow) => ({
  id: b.id,
  title: b.title,
  sub: b.sub,
  href: b.href,
  visible: b.visible,
})
const banners = (db: Db) =>
  db<BannerRow[]>`select * from banners order by position, id`

export async function listBanners(sql: Sql, st: BizState): Promise<Reply> {
  if (st === "error") return failure()
  if (st === "empty") return { status: 200, body: [] }
  const rows = (await banners(sql)).map(bannerOf)
  return {
    status: 200,
    body:
      st === "long"
        ? rows.map((r, i) =>
            i === 0
              ? {
                  ...r,
                  title: "아주 긴 배너 제목이 표를 깨지 않는지 보는 글",
                  sub: "아주 긴 부제가 표를 깨지 않는지 보는 글입니다 — 말줄임",
                  href: `/products?category=box&tab=new&q=${"긴주소".repeat(12)}`,
                }
              : r
          )
        : rows,
  }
}

function checkBanner(b: Record<string, unknown>, creating: boolean) {
  const errors: FieldError[] = []
  const next: {
    title?: string
    sub?: string | null
    href?: string
    visible?: boolean
  } = {}
  if (creating || b.title !== undefined)
    next.title = text(errors, "title", "제목", b.title, TEXT_LIMITS.bannerTitle)
  if (b.sub !== undefined) {
    if (b.sub === null || (typeof b.sub === "string" && !b.sub.trim()))
      next.sub = null
    else next.sub = text(errors, "sub", "부제", b.sub, TEXT_LIMITS.bannerSub)
  } else if (creating) next.sub = null
  if (creating || b.href !== undefined) {
    const h = typeof b.href === "string" ? b.href.trim() : ""
    if (!isSiteHref(h) || h.length > TEXT_LIMITS.bannerHref[1])
      errors.push({
        field: "href",
        message:
          "링크는 같은 사이트 주소로 넣어 주십시오 — /로 시작(예: /products?category=box) · 200자까지.",
      })
    else next.href = h
  }
  if (creating || b.visible !== undefined) {
    if (typeof b.visible !== "boolean")
      errors.push({
        field: "visible",
        message: "노출은 켜기 · 끄기(true · false)로 보내 주십시오.",
      })
    else next.visible = b.visible
  }
  return { errors, next }
}

/** 거래처 홈이 보이는 노출 배너 수(사용자 웹 home-sections — 앞 하나 + 둘). 넘게 켜면 넷째부터 홈에 안 보였다(D03 · 결정 R04) */
export const HOME_BANNER_MAX = 3
const visibleFull = (all: BannerRow[]) =>
  all.filter((x) => x.visible).length >= HOME_BANNER_MAX
const BANNER_FULL = {
  field: "visible",
  message: `거래처 홈에는 노출 배너가 ${HOME_BANNER_MAX}개까지 보입니다. 다른 배너를 숨긴 뒤 노출로 켜 주십시오.`,
}

export async function createBanner(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!key) return keyRequired("배너 더하기")
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "배너(title · sub · href · visible)를 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  return remembered(
    sql,
    rules,
    `banner:new:${me.id}`,
    key,
    b,
    async (tx) => {
      const c = checkBanner(b, true)
      if (c.errors.length) return invalid(c.errors)
      await tx`lock table banners in share row exclusive mode`
      const all = await banners(tx)
      if (c.next.visible && visibleFull(all)) return invalid([BANNER_FULL])
      const n = {
        id: nextId(
          "bn-",
          all.map((x) => x.id)
        ),
        title: c.next.title!,
        sub: c.next.sub ?? null,
        href: c.next.href!,
        visible: c.next.visible!,
        position: Math.max(0, ...all.map((x) => x.position)) + 1,
      }
      await tx`insert into banners ${tx(n)}`
      await record(
        tx,
        actorOf(me),
        "banner.create",
        { type: "banner", id: n.id, label: n.title },
        `배너를 더함 — ${n.visible ? "노출" : "숨김"} · ${n.href}`
      )
      return { status: 201, body: bannerOf(n) }
    },
    keyReused()
  )
}

export async function updateBanner(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest(
      "바꿀 칸(title · sub · href · visible · position)을 JSON 객체로 보내 주십시오."
    )
  const b = body as Record<string, unknown>
  if (
    ["title", "sub", "href", "visible", "position"].every(
      (k) => b[k] === undefined
    )
  )
    return badRequest("바꿀 칸이 없습니다.")
  return remembered(
    sql,
    rules,
    `banner:${id}:${me.id}`,
    key,
    b,
    async (tx) => {
      await tx`lock table banners in share row exclusive mode`
      const all = await banners(tx)
      const n = all.find((x) => x.id === id)
      if (!n) return notFound("배너", id)
      const c = checkBanner(b, false)
      const to = positionOf(all.length, b.position, c.errors)
      if (c.errors.length) return invalid(c.errors)
      if (c.next.visible === true && !n.visible && visibleFull(all))
        return invalid([BANNER_FULL])
      const said: string[] = []
      if (c.next.title !== undefined && c.next.title !== n.title)
        said.push(`제목 「${n.title}」 → 「${c.next.title}」`)
      if (c.next.sub !== undefined && c.next.sub !== n.sub)
        said.push("부제를 고침")
      if (c.next.href !== undefined && c.next.href !== n.href)
        said.push(`링크 ${n.href} → ${c.next.href}`)
      if (c.next.visible !== undefined && c.next.visible !== n.visible)
        said.push(c.next.visible ? "노출" : "숨김")
      const next: BannerRow = {
        ...n,
        title: c.next.title ?? n.title,
        sub: c.next.sub !== undefined ? c.next.sub : n.sub,
        href: c.next.href ?? n.href,
        visible: c.next.visible ?? n.visible,
      }
      await tx`update banners set title = ${next.title}, sub = ${next.sub}, href = ${next.href}, visible = ${next.visible} where id = ${id}`
      if (to !== undefined) {
        const order = all.map((x) => x.id)
        const from = order.indexOf(id) + 1
        if (from !== to) {
          order.splice(from - 1, 1)
          order.splice(to - 1, 0, id)
          await renumber(tx, "banners", order)
          said.push(`자리 ${from} → ${to}`)
        }
      }
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "banner.update",
          { type: "banner", id, label: next.title },
          said.join(" · ")
        )
      return { status: 200, body: bannerOf(next) }
    },
    keyReused()
  )
}

export async function deleteBanner(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  id: string,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `banner-del:${id}:${me.id}`,
    key,
    null,
    async (tx) => {
      const [n] = await tx<
        BannerRow[]
      >`delete from banners where id = ${id} returning *`
      if (!n) return notFound("배너", id)
      await record(
        tx,
        actorOf(me),
        "banner.delete",
        { type: "banner", id, label: n.title },
        "배너를 지움"
      )
      return { status: 204, body: null }
    },
    keyReused()
  )
}
