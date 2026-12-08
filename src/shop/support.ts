// 공지 · FAQ · 문의(계약 「고객 지원」) — 사용자 웹 목 lib/mock/support.ts와 같은 판정
// 공지 · FAQ는 누구나 · 문의는 로그인한 계정(승인 대기도 — A2 · A23) · 문의에 상품 · 내 주문을 붙일 수 있다
import type { Sql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { nowMs, pageSizeCap } from "../clock.ts"
import { remembered } from "../idempotency.ts"
import { type Reply, common, ok } from "../reply.ts"
import type { Account } from "./data.ts"
import { paginate } from "./products.ts"

type NoticeRow = {
  id: string
  title: string
  body: string
  published_at: Date
  pinned: boolean
}
const toNotice = (n: NoticeRow) => ({
  id: n.id,
  title: n.title,
  body: n.body,
  publishedAt: n.published_at.toISOString(),
  pinned: n.pinned,
})

/** 공지 — 고정 먼저, 그다음 게시일 최근(동점은 id 내림차순) */
export async function listNotices(
  sql: Sql,
  rules: Settings,
  query: { page?: number; size?: number }
): Promise<Reply> {
  const rows = await sql<NoticeRow[]>`
    select * from notices order by pinned desc, published_at desc, id desc`
  return paginate(rules, rows.map(toNotice), query, await pageSizeCap(sql))
}

export async function getNotice(
  sql: Sql,
  rules: Settings,
  id: string
): Promise<Reply> {
  const [n] = await sql<NoticeRow[]>`select * from notices where id = ${id}`
  return n
    ? ok(toNotice(n))
    : common(
        rules,
        404,
        "NOT_FOUND",
        "not-found",
        "공지를 찾을 수 없습니다. 공지사항 목록에서 다시 찾아 주십시오."
      )
}

export async function listFaqs(sql: Sql): Promise<Reply> {
  const rows = await sql<
    { id: string; category: string; question: string; answer: string }[]
  >`select id, category, question, answer from faqs order by position`
  return ok(
    rows.map((f) => ({
      id: f.id,
      category: f.category,
      question: f.question,
      answer: f.answer,
    }))
  )
}

type InquiryRow = {
  id: string
  subject: string
  body: string
  product_id: string | null
  order_id: string | null
  created_at: Date
  answer: string | null
  answered_at: Date | null
  answer_edited_at: Date | null
}
const toInquiry = (q: InquiryRow) => ({
  id: q.id,
  subject: q.subject,
  body: q.body,
  productId: q.product_id,
  orderId: q.order_id,
  status: q.answer ? "answered" : "waiting",
  answer: q.answer,
  createdAt: q.created_at.toISOString(),
  answeredAt: q.answered_at ? q.answered_at.toISOString() : null,
  answerEditedAt: q.answer_edited_at ? q.answer_edited_at.toISOString() : null,
})

export async function listInquiries(
  sql: Sql,
  rules: Settings,
  acc: Account,
  query: { page?: number; size?: number }
): Promise<Reply> {
  const rows = await sql<InquiryRow[]>`
    select * from inquiries where account_id = ${acc.id}
    order by created_at desc, length(id) desc, id desc`
  return paginate(rules, rows.map(toInquiry), query, await pageSizeCap(sql))
}

export async function getInquiry(
  sql: Sql,
  rules: Settings,
  acc: Account,
  id: string
): Promise<Reply> {
  const [q] = await sql<InquiryRow[]>`
    select * from inquiries where id = ${id} and account_id = ${acc.id}`
  return q
    ? ok(toInquiry(q))
    : common(
        rules,
        404,
        "NOT_FOUND",
        "not-found",
        "문의를 찾을 수 없습니다. 내 문의에서 다시 찾아 주십시오."
      )
}

const textIn = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && v.trim().length >= min && v.length <= max

export async function createInquiry(
  sql: Sql,
  rules: Settings,
  acc: Account,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(sql, rules, `inquiry:${acc.id}`, key, body, async (tx) => {
    const b = (body ?? {}) as Record<string, unknown>
    const productOk =
      b.productId == null ||
      (typeof b.productId === "string" &&
        (await tx`select 1 from products where id = ${b.productId}`).length > 0)
    const orderOk =
      b.orderId == null ||
      (typeof b.orderId === "string" &&
        (
          await tx`select 1 from orders where id = ${b.orderId} and account_id = ${acc.id}`
        ).length > 0)
    if (
      !textIn(b.subject, 2, 80) ||
      !textIn(b.body, 5, 2000) ||
      !productOk ||
      !orderOk
    )
      return common(
        rules,
        400,
        "BAD_REQUEST",
        "bad-request",
        "제목(2-80자) · 내용(5-2000자)을 입력하고, 관련 상품 · 주문이 맞는지 확인해 주십시오."
      )
    const [seq] = await tx<
      { n: string }[]
    >`select nextval('inquiry_seq')::text as n`
    const id = `iq-${seq!.n}`
    await tx`insert into inquiries ${tx({
      id,
      account_id: acc.id,
      subject: b.subject.trim(),
      body: b.body.trim(),
      product_id: (b.productId as string | null | undefined) ?? null,
      order_id: (b.orderId as string | null | undefined) ?? null,
      created_at: new Date(await nowMs(tx)),
      answer: null,
      answered_at: null,
      answer_edited_at: null,
    })}`
    const [q] = await tx<InquiryRow[]>`select * from inquiries where id = ${id}`
    return ok(toInquiry(q!), 201)
  })
}
