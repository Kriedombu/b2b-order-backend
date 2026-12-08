// 어드민 운영 설정(M13 · 검수 2-6) — 어드민 레포의 목(lib/mock/settings.ts)과 같은 판정 · 문구 · 감사 기록
// 보낸 칸만 바꾼다 · 범위 밖은 422. 바꾼 값은 다음 주문 · 견적부터(MA15) — 낸 주문의 입금 기한(pay_deadline)은 저장된 값이라 그대로
// 표는 사용자 웹과 같은 app_settings 한 줄 — 어드민에서 바꾼 것이 거래처 화면(입금 계좌 · 약관 판)에 바로. 부가세율은 읽기만
import { isBank } from "../shop/rules.ts"
import type { Sql } from "postgres"

import type { Settings } from "../contract-types.ts"
import { remembered } from "../idempotency.ts"
import type { Reply } from "../reply.ts"
import { loadSettings } from "../shop/data.ts"
import { type BizState, failure, josa } from "./biz.ts"
import {
  type FieldError,
  badRequest,
  invalid,
  keyReused,
  record,
} from "./http.ts"
import { type AdminRow, actorOf } from "./platform.ts"

const LIMITS = {
  transferDeadlineDays: [1, 14],
  returnPeriodDays: [1, 30],
  quoteValidDays: [1, 90],
} as const
const LABEL = {
  transferDeadlineDays: "입금 기한",
  returnPeriodDays: "반품 기한",
  quoteValidDays: "견적 유효 일수",
} as const
const DOC_LABEL = { terms: "이용약관", privacy: "개인정보 처리방침" } as const
const DOC_VERSION = /^\d{4}-\d{2}-\d{2}$/
const DAYS = Object.keys(LABEL) as (keyof typeof LABEL)[]

/** GET /admin/settings */
export async function getSettings(sql: Sql, st: BizState): Promise<Reply> {
  if (st === "error") return failure()
  return { status: 200, body: await loadSettings(sql) }
}

/** PATCH /admin/settings — 보낸 칸만. 200 · 400 · 422 */
export async function updateSettings(
  sql: Sql,
  rules: Settings,
  me: AdminRow,
  body: unknown,
  key: string | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  if (!body || typeof body !== "object" || Array.isArray(body))
    return badRequest("바꿀 설정을 JSON 객체로 보내 주십시오.")
  const b = body as Record<string, unknown>
  const keys = [...DAYS, "depositAccount", "documents"]
  if (keys.every((k) => b[k] === undefined))
    return badRequest("바꿀 칸이 없습니다.")
  return remembered(
    sql,
    rules,
    `settings:${me.id}`,
    key,
    b,
    async (tx) => {
      await tx`select 1 from app_settings where id = 1 for update`
      const before = await loadSettings(tx)
      const errors: FieldError[] = []
      const next: Partial<Settings> = {}
      for (const k of DAYS) {
        if (b[k] === undefined) continue
        const [min, max] = LIMITS[k]
        const v = b[k]
        if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
          errors.push({
            field: k,
            message: `${josa(LABEL[k], "은/는")} ${min}일부터 ${max}일까지입니다.`,
          })
        else next[k] = v
      }
      if (b.depositAccount !== undefined) {
        const a = (b.depositAccount ?? {}) as Record<string, unknown>
        const t = (v: unknown) => (typeof v === "string" ? v.trim() : "")
        if (!isBank(t(a.bank)))
          errors.push({
            field: "depositAccount.bank",
            message:
              "은행을 목록에서 고르거나, 목록에 없으면 「기타: 은행 이름」으로 넣어 주십시오(30자까지).",
          })
        if (!/^[0-9-]{6,20}$/.test(t(a.number)))
          errors.push({
            field: "depositAccount.number",
            message: "계좌 번호는 숫자 · 하이픈 6-20자로 넣어 주십시오.",
          })
        if (!t(a.holder) || t(a.holder).length > 30)
          errors.push({
            field: "depositAccount.holder",
            message: "예금주를 30자까지 넣어 주십시오.",
          })
        next.depositAccount = {
          bank: t(a.bank),
          number: t(a.number),
          holder: t(a.holder),
        }
      }
      if (b.documents !== undefined) {
        const docs = Array.isArray(b.documents)
          ? (b.documents as { doc?: unknown; version?: unknown }[])
          : null
        if (!docs)
          return badRequest("약관 판(documents)은 배열로 보내 주십시오.")
        const seen = new Set<string>()
        const list = structuredClone(before.documents)
        for (const d of docs) {
          const doc = d.doc as keyof typeof DOC_LABEL
          if (
            typeof d.doc !== "string" ||
            !Object.hasOwn(DOC_LABEL, doc) ||
            seen.has(doc)
          )
            return badRequest(
              "약관 판의 doc은 terms · privacy 가운데 하나씩입니다."
            )
          seen.add(doc)
          if (typeof d.version !== "string" || !DOC_VERSION.test(d.version))
            errors.push({
              field: `documents.${doc}`,
              message: `${DOC_LABEL[doc]} 판은 날짜(YYYY-MM-DD)로 넣어 주십시오.`,
            })
          else {
            const row = list.find((x) => x.doc === doc)
            if (row) row.version = d.version
          }
        }
        next.documents = list
      }
      if (errors.length) return invalid(errors)
      const said: string[] = []
      for (const k of DAYS)
        if (next[k] !== undefined && next[k] !== before[k])
          said.push(`${LABEL[k]} ${before[k]}일 → ${next[k]}일`)
      if (
        next.depositAccount &&
        JSON.stringify(next.depositAccount) !==
          JSON.stringify(before.depositAccount)
      )
        said.push(
          `입금 계좌 ${before.depositAccount.bank} ${before.depositAccount.number} → ${next.depositAccount.bank} ${next.depositAccount.number}`
        )
      for (const d of next.documents ?? []) {
        const was = before.documents.find((x) => x.doc === d.doc)?.version
        if (was !== d.version)
          said.push(`${DOC_LABEL[d.doc]} 판 ${was} → ${d.version}`)
      }
      const s = { ...before, ...next }
      await tx`update app_settings set
        transfer_deadline_days = ${s.transferDeadlineDays},
        return_period_days = ${s.returnPeriodDays},
        quote_valid_days = ${s.quoteValidDays ?? before.quoteValidDays ?? 30},
        deposit_bank = ${s.depositAccount.bank},
        deposit_number = ${s.depositAccount.number},
        deposit_holder = ${s.depositAccount.holder},
        documents = ${tx.json(s.documents)}
        where id = 1`
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "settings.update",
          { type: "settings", id: "settings", label: "운영 설정" },
          said.join(" · ")
        )
      return { status: 200, body: await loadSettings(tx) }
    },
    keyReused()
  )
}
