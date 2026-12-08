// 응답 한 벌 — 상태 코드 + 본문. 연산은 이것을 돌려주고(재전송 기록도 이것을 저장한다) 라우트가 HTTP 응답으로 바꾼다(send)
// 성공은 JSON, 실패는 RFC 9457 problem+json + code(계약 머리 설명). type은 상대 주소 /problems/<slug>(사용자 웹 목 lib/mock/http.ts와 같다)
// 문구는 src/messages.ts(사용자 웹 lib/api/messages.ts의 사본 — pnpm check:messages)
import type { Context } from "hono"

import type { Settings } from "./contract-types.ts"
import {
  type CodeOf,
  type CommonCode,
  type RejectionGroup,
  rejection,
} from "./messages.ts"

export type Reply = { status: number; body: unknown }
/** 내려받기 응답 — 파일 이름에 넣을 거래처(fileParty — 공급가 양식 · 1.12.0) · 기간 꼬리(fileTag — 「일-2026-10-15_2026-11-14」 · 6차 고침 24).
 *  이름 = 이름-[거래처-][기간-]YYYY-MM-DD-HHmmss.csv(만든 한국 시각 · 1.12.0 · 6차 고침 31 — src/admin/api.ts csvOf) */
export type FileReply = Reply & { fileTag?: string; fileParty?: string }

const PROBLEM_BASE = "/problems/"

export const ok = (body: unknown, status = 200): Reply => ({ status, body })
export const done = (): Reply => ({ status: 204, body: null })

/** 실패 응답 — detail은 「이유 + 다음에 할 일」 */
export function problem(
  status: number,
  code: string,
  slug: string,
  title: string,
  detail: string,
  extra?: object
): Reply {
  return {
    status,
    body: { type: PROBLEM_BASE + slug, title, status, code, detail, ...extra },
  }
}

type Rules = Pick<Settings, "transferDeadlineDays" | "returnPeriodDays">

/** 공용 거절(400 · 401 · 403 · 404 · 422) — 문구는 messages의 common 묶음, detail을 주면 그것으로 */
export function common(
  rules: Rules,
  status: number,
  code: CommonCode,
  slug: string,
  detail?: string
): Reply {
  const r = rejection("common", code, rules)
  return problem(status, code, slug, r.title, detail ?? r.detail)
}

/** 계약 거절(409 등) — 묶음 · 코드의 문구 + extra(걸린 품목 등) */
export function reject<G extends RejectionGroup>(
  rules: Rules,
  group: G,
  status: number,
  code: CodeOf<G>,
  slug: string,
  extra?: object
): Reply {
  const r = rejection(group, code, rules)
  return problem(status, code, slug, r.title, r.detail, extra)
}

/** HTTP 응답으로 — 204는 본문 없음, 400 이상은 problem+json */
export function send(c: Context, r: Reply): Response {
  if (r.status === 204) return c.body(null, 204)
  return c.body(JSON.stringify(r.body), r.status as 200, {
    "content-type":
      r.status >= 400 ? "application/problem+json" : "application/json",
  })
}
