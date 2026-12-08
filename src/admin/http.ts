// 어드민 연산 공용 — 응답 모양 · 권한 · 쪽 · 감사 기록. 어드민 레포의 목(lib/mock/http.ts · biz.ts · platform.ts · audit.ts)과 같은 규칙:
//   problem type은 code를 소문자 · 하이픈으로(/problems/<slug>) · 문구는 「~습니다」 · 칸 오류는 422 VALIDATION + errors[] · 목록 { items, page, size, total } · size 상한 100 · 기본 20
//   역할은 고정 둘 — 최고 관리자만: 관리자 계정 · 감사 기록 · 입금 확인 되돌리기 · 주문 내려받기(개인정보)
//   감사 기록 시각은 실제 시각(시험 시계와 무관 — 어드민 목과 같다) · 조회(*.view)는 같은 사람 · 같은 대상을 30분 안에 다시 열면 한 줄로(6차 고침 28)
import type { Db } from "../shop/data.ts"
import { rejection } from "../messages.ts"
import type { Reply } from "../reply.ts"

export function problem(
  status: number,
  code: string,
  title: string,
  detail: string,
  extra?: object
): Reply {
  return {
    status,
    body: {
      type: "/problems/" + code.toLowerCase().replace(/_/g, "-"),
      title,
      status,
      code,
      detail,
      ...extra,
    },
  }
}

export type FieldError = { field: string; message: string }

export const badRequest = (detail: string) =>
  problem(400, "BAD_REQUEST", "요청이 올바르지 않습니다", detail)
export const invalid = (errors: FieldError[]) =>
  problem(
    422,
    "VALIDATION",
    "입력을 확인해 주십시오",
    `고칠 칸이 ${errors.length}개 있습니다. 칸마다 적힌 이유를 보고 고친 뒤 다시 저장해 주십시오.`,
    { errors }
  )
export const unauthorized = () =>
  problem(
    401,
    "UNAUTHORIZED",
    "로그인이 필요합니다",
    "로그인하지 않았거나 로그인이 끝났습니다. 다시 로그인해 주십시오."
  )
/** 같은 키 · 다른 본문(어드민 문구) */
export const keyReused = () =>
  problem(
    422,
    "IDEMPOTENCY_KEY_REUSED",
    "같은 요청 키를 다른 내용에 썼습니다",
    "화면을 새로 고친 뒤 다시 시도해 주십시오."
  )

// ── 역할 · 권한 ────────────────────────────────────────────

export type Role = "super_admin" | "operator"
export type Permission =
  | "admins"
  | "audit"
  | "revert_payment"
  | "pii_export"
  | "cancel_order"
  | "suspend_account"
  | "biz_cert"
const GRANTS: Record<Role, readonly Permission[]> = {
  super_admin: [
    "admins",
    "audit",
    "revert_payment",
    "pii_export",
    "cancel_order",
    "suspend_account",
    "biz_cert",
  ],
  operator: [],
}
export const can = (role: Role, need: Permission) => GRANTS[role].includes(need)
export const ROLE_LABEL: Record<Role, string> = {
  super_admin: "최고 관리자",
  operator: "운영자",
}
export const isRole = (v: unknown): v is Role =>
  typeof v === "string" && Object.hasOwn(ROLE_LABEL, v)
const PERMISSION_NOTE: Record<Permission, string> = {
  admins:
    "관리자 계정은 「최고 관리자」 역할만 볼 수 있습니다. 필요하면 최고 관리자에게 요청하십시오.",
  audit:
    "감사 기록은 「최고 관리자」 역할만 볼 수 있습니다. 필요하면 최고 관리자에게 요청하십시오.",
  pii_export:
    "주문 내려받기는 받는 분 · 연락처 · 주소가 든 개인정보라 「최고 관리자」 역할만 할 수 있습니다. 필요하면 최고 관리자에게 요청하십시오.",
  cancel_order:
    "취소 요청 없이 주문을 취소하는 일은 「최고 관리자」 역할만 할 수 있습니다(환불 · 카드 취소가 따라오는 일 — 계약 1.8.0 Q09). 거래처에게 「취소 요청」을 안내하거나 최고 관리자에게 요청하십시오.",
  suspend_account:
    "거래처 정지 · 해제는 「최고 관리자」 역할만 할 수 있습니다(1.10.0 결정 ① — 거래처의 로그인 · 주문이 막히는 일). 필요하면 최고 관리자에게 요청하십시오.",
  biz_cert:
    "승인된 거래처의 사업자등록증은 「최고 관리자」 역할만 열 수 있습니다(1.10.0 · 8-③ — 개인정보가 든 서류). 필요하면 최고 관리자에게 요청하십시오.",
  revert_payment:
    "입금 확인 되돌리기는 「최고 관리자」 역할만 할 수 있습니다(돈이 걸린 바로잡기 — 어드민 화면 정리 MA24). 필요하면 최고 관리자에게 요청하십시오.",
}
export const forbidden = (need: Permission) =>
  problem(
    403,
    "FORBIDDEN",
    "이 기능을 쓸 권한이 없습니다",
    PERMISSION_NOTE[need]
  )

/** 데모 배포의 체험 관리자에게 막힌 동작(계약 1.14.0 — code DEMO_LOCKED · 공통 코드 · 403). 문구는 공통 코드 문구 한 곳 — src/messages.ts(사용자 웹 원본의 사본) common 묶음 */
export const demoLocked = () => {
  const r = rejection("common", "DEMO_LOCKED", {
    transferDeadlineDays: 0,
    returnPeriodDays: 0,
  })
  return problem(403, "DEMO_LOCKED", r.title, r.detail)
}

// ── 쪽 ─────────────────────────────────────────────────────

export const PAGE_SIZE = 20
export const PAGE_MAX = 100

/** 쪽 번호 상한(합본 R31 — 끝없는 쪽 번호가 그대로 응답에 실렸다 · 거래처 목록과 같은 값) */
const PAGE_NO_MAX = 100_000

/** 쪽 · 쪽 크기 — 틀리면 400 문구, 맞으면 [쪽, 깎은 크기](상한 100) */
export function paging(q: {
  page?: number
  size?: number
}): [number, number] | string {
  const page = q.page ?? 1
  const size = q.size ?? PAGE_SIZE
  if (!Number.isInteger(page) || page < 1 || page > PAGE_NO_MAX)
    return `쪽(page)은 1-${PAGE_NO_MAX}의 정수입니다.`
  if (!Number.isInteger(size) || size < 1)
    return "쪽 크기(size)는 1 이상의 정수입니다."
  return [page, Math.min(PAGE_MAX, size)]
}

export const pageOf = <T>(rows: T[], page: number, size: number) => ({
  items: rows.slice((page - 1) * size, page * size),
  page,
  size,
  total: rows.length,
})

// ── 감사 기록 ──────────────────────────────────────────────

export type Actor = { name: string; email: string }
export type Target = { type: string; id: string; label: string } | null
/** 조회 감사(account.view · signup.view · order.view) 겹침 창 — 30분(6차 고침 28 · 전에는 10초 — 새로고침 · 탭 오가기로 줄이 쌓였다) */
export const VIEW_DEDUPE_MS = 30 * 60_000

/** 한 줄 쌓기 — 조회는 같은 사람 · 같은 대상이 30분 안이면 건너뛴다 */
export async function record(
  db: Db,
  actor: Actor,
  action: string,
  target: Target,
  summary: string
) {
  if (action.endsWith(".view")) {
    const [last] = await db<{ at: Date }[]>`
      select at from audit_log
      where action = ${action} and actor_email = ${actor.email}
        and target_id is not distinct from ${target?.id ?? null}
      order by at desc, n desc limit 1`
    if (last && Date.now() - last.at.getTime() < VIEW_DEDUPE_MS) return
  }
  await db`insert into audit_log
    (n, at, actor_email, actor_name, action, target_type, target_id, target_label, summary)
    values (nextval('audit_seq'), ${new Date()}, ${actor.email}, ${actor.name}, ${action},
      ${target?.type ?? null}, ${target?.id ?? null}, ${target?.label ?? null}, ${summary})`
}

export type AuditRow = {
  n: number
  at: Date
  actor_email: string
  actor_name: string
  action: string
  target_type: string | null
  target_id: string | null
  target_label: string | null
  summary: string
}
export const toAudit = (r: AuditRow) => ({
  id: `L-${String(r.n).padStart(6, "0")}`,
  at: r.at.toISOString(),
  actor: { email: r.actor_email, name: r.actor_name },
  action: r.action,
  target:
    r.target_type === null
      ? null
      : {
          type: r.target_type,
          id: r.target_id ?? "",
          label: r.target_label ?? "",
        },
  summary: r.summary,
})
