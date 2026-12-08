// 찾기 비교 — 소문자로 · 빈칸 · 하이픈 · 가운뎃점 · 밑줄을 빼고 맞춘다(C 처음-03 하이픈 없는 품번 · 운영-07 하이픈 없는 주문번호 · 붙여 쓴 상호)
// 원래 글 그대로도 맞춰 본다(빼고 나면 빈 검색어 — 「-」만 넣은 경우 — 는 원래 글로만)
// 한글은 자모로 풀어 부분 비교(계약 1.12.0 · 마 · 6차 고침 16-18): 「박ㅅ」 · 「밗」 · 「ㅂ」 · 「바」가 「박스」를 찾는다(조합 중인 글자 — 안드로이드 Gboard).
//   es-hangul disassemble은 글자마다 따로 풀고 한글이 아닌 글자는 그대로 둔다 → 영문 · 숫자 · 기호 검색 결과는 전과 같고, 한글은 전 결과를 포함해 넓어진다
//   (알고 받는 넓어짐: 「각」 ㄱㅏㄱ이 「가구」 ㄱㅏㄱㅜ도 찾는다). 비교는 앱에서 — SQL 열 저장 대신(계약 1.12.0)
import { disassemble } from "es-hangul"

/** 자모로 푼 글 — 조합형(NFD)으로 온 한글도 같게 */
export const jamo = (s: string): string => disassemble(s.normalize("NFC"))

/** 비교용으로 누른 글 */
export const squash = (s: string): string =>
  s.toLowerCase().replace(/[\s\-·_]/g, "")

/** 검색어가 글 가운데 하나에 들어 있나 */
export function matches(query: string, ...texts: string[]): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const n = squash(q)
  const nj = n === "" ? "" : jamo(n)
  return texts.some(
    (t) =>
      t.toLowerCase().includes(q) || (nj !== "" && jamo(squash(t)).includes(nj))
  )
}

/** 자모 비교만(빈칸 · 하이픈 무시는 더하지 않음 — 전에 includes만 쓰던 문의 · 공지 · 관리자 목록: 영문 결과가 바뀌지 않게) */
export function hasText(query: string, ...texts: string[]): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const qj = jamo(q)
  return texts.some(
    (t) => t.toLowerCase().includes(q) || jamo(t.toLowerCase()).includes(qj)
  )
}

/** 거래처 상품 목록의 찾기(전에는 SQL strpos — 같은 칸 묶음 · 같은 빼기): all이면 칸마다 원래 글 + 세 칸을 이어 붙여 뺀 글 · 아니면 그 칸 */
export function productMatches(
  field: string,
  query: string,
  p: { name: string; sku: string; spec: string }
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const n = squash(q)
  const nj = n === "" ? "" : jamo(n)
  const cells =
    field === "name"
      ? [p.name]
      : field === "sku"
        ? [p.sku]
        : field === "spec"
          ? [p.spec]
          : [p.name, p.sku, p.spec]
  return (
    cells.some((t) => t.toLowerCase().includes(q)) ||
    (nj !== "" && jamo(squash(cells.join(" "))).includes(nj))
  )
}

// ── 검색 칸 고르기(계약 1.11.0 · 라 — field · 기본 all = 전과 같음) ──

/** 상품(ProductSearchField) — all 품명 · 품번 · 규격 · 아니면 그 칸만 */
export const productTexts = (
  field: string | undefined,
  r: { name: string; sku: string; spec: string }
): string[] =>
  field === "name"
    ? [r.name]
    : field === "sku"
      ? [r.sku]
      : field === "spec"
        ? [r.spec]
        : [r.name, r.sku, r.spec]

/** 거래처 · 가입 신청(DealerSearchField) — q는 소문자로 다듬은 검색어 · 사업자등록번호는 숫자 3자 이상 */
export function dealerMatches(
  field: string | undefined,
  q: string,
  r: { companyName: string; managerName: string; bizNo: string },
  email: string
): boolean {
  const digits = q.replace(/[^0-9]/g, "")
  const biz = digits.length >= 3 && r.bizNo.includes(digits)
  if (field === "company") return matches(q, r.companyName)
  if (field === "manager") return matches(q, r.managerName)
  if (field === "email") return email.toLowerCase().includes(q)
  if (field === "bizNo") return biz
  return matches(q, r.companyName, r.managerName) || email.includes(q) || biz
}

/** field 값 검사 — 틀리면 400 문구 · 맞거나 없으면 null */
export const fieldProblem = (
  field: string | undefined,
  allowed: readonly string[]
): string | null =>
  field === undefined || allowed.includes(field)
    ? null
    : `검색 칸(field)은 ${allowed.join(" · ")} 가운데 하나입니다.`
