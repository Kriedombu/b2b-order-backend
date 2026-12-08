// CSV 읽기 · 쓰기 — 의존성 없이(어드민 레포 lib/csv.ts와 같다 · M12 「CSV만」). RFC 4180 꼴: 쉼표 구분 · 큰따옴표로 감싼 칸 안의 쉼표 · 줄바꿈 · ""(따옴표 하나)
// 쓰기는 첫머리 BOM(엑셀이 UTF-8로 열게) · 줄 끝 CRLF. 읽기는 BOM · CRLF · LF 모두 받는다

const BOM = "﻿"

/** 엑셀이 숫자로 바꾸지 않게 할 칸(우편번호 · 숫자만 적은 연락처 — 앞 0이 떨어졌다 · C 운영-20). 숫자만인 값은 ="06236"으로 쓴다 — 우리가 검사한 숫자뿐이라 수식 주입이 아니다 */
export type TextCell = { text: string }
export const asText = (text: string): TextCell => ({ text })
type Cell = string | number | boolean | null | undefined | TextCell

/** 한 칸 — 쉼표 · 따옴표 · 줄바꿈 · 앞뒤 빈칸이 있으면 큰따옴표로 감싼다. 수식으로 읽힐 첫 글자(= + - @ 탭 CR)는 앞에 '를 붙인다(CSV 수식 주입 — OWASP) */
function cell(v: Cell): string {
  if (typeof v === "object" && v !== null)
    return /^[0-9]+$/.test(v.text) ? `"=""${v.text}"""` : cell(v.text)
  let t = v === null || v === undefined ? "" : String(v)
  // 숫자 전체 · 「-」 한 글자(공급가 지움 표시 — 수식이 아니다)는 그대로
  if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t) && t !== "-")
    t = `'${t}`
  return /[",\r\n]|^\s|\s$/.test(t) ? `"${t.replaceAll('"', '""')}"` : t
}

/** 한 번에 내려받는 줄 상한(감사 기록 — 구현 판단 ③ 2026-11-13 · 주문 — 1.12.0 · 6차 고침 25). 넘으면 422 from 「기간을 좁혀」 */
export const EXPORT_ROW_MAX = 10_000

/** 내려받기 이름의 만든 시각(1.12.0 · 6차 고침 31) — 한국 시각 YYYY-MM-DD-HHmmss */
export const kstStamp = (ms: number): string => {
  const s = new Date(ms + 9 * 3_600_000).toISOString()
  return `${s.slice(0, 10)}-${s.slice(11, 13)}${s.slice(14, 16)}${s.slice(17, 19)}`
}

/** 파일 이름에 넣을 글(거래처 상호 — 1.12.0 · 상품 검색어 — 1.13.0은 20자) — 못 쓰는 글자(\ / : * ? " < > | · 제어 문자)를 빼고 빈칸을 하나로 · 앞뒤 빈칸 · 끝 마침표를 떼고 max자(기본 40)까지. 남는 것이 없으면 fallback */
export function fileSafe(name: string, fallback: string, max = 40): string {
  const cut = [
    ...name
      // eslint-disable-next-line no-control-regex -- 제어 문자를 빼는 것이 목적
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  ]
    .slice(0, max)
    .join("")
    .replace(/[.\s]+$/, "")
  return cut || fallback
}

/** 줄들 → CSV 글(BOM + CRLF) */
export function toCsv(rows: Cell[][]): string {
  return BOM + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n"
}

/** CSV 글 → 줄들(칸은 글 그대로). 빈 끝 줄은 뺀다. 따옴표가 닫히지 않으면 Error */
export function parseCsv(text: string): string[][] {
  const s = text.startsWith(BOM) ? text.slice(1) : text
  const rows: string[][] = []
  let row: string[] = []
  let f = ""
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          f += '"'
          i++
        } else quoted = false
      } else f += c
      continue
    }
    if (c === '"' && f === "") quoted = true
    else if (c === ",") {
      row.push(f)
      f = ""
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++
      row.push(f)
      rows.push(row)
      row = []
      f = ""
    } else f += c
  }
  if (quoted) throw new Error("따옴표가 닫히지 않은 칸이 있습니다")
  if (f !== "" || row.length) {
    row.push(f)
    rows.push(row)
  }
  return rows.filter((r) => !(r.length === 1 && r[0]!.trim() === ""))
}

/** CSV 글 → 줄(칸 + 그 줄이 시작한 파일의 물리 줄 번호 — 머리 줄 = 1 · 빈 줄 · 따옴표 안 줄바꿈을 센다 · 1.10.0 가져오기 엔진). 따옴표가 닫히지 않으면 Error */
export function parseCsvRecords(
  text: string
): { cells: string[]; line: number }[] {
  const s = text.startsWith(BOM) ? text.slice(1) : text
  const out: { cells: string[]; line: number }[] = []
  let row: string[] = []
  let f = ""
  let quoted = false
  let line = 1
  let start = 1
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          f += '"'
          i++
        } else quoted = false
      } else {
        if (c === "\n" || (c === "\r" && s[i + 1] !== "\n")) line++
        f += c
      }
      continue
    }
    if (c === '"' && f === "") quoted = true
    else if (c === ",") {
      row.push(f)
      f = ""
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++
      row.push(f)
      out.push({ cells: row, line: start })
      line++
      start = line
      row = []
      f = ""
    } else f += c
  }
  if (quoted) throw new Error("따옴표가 닫히지 않은 칸이 있습니다")
  if (f !== "" || row.length) {
    row.push(f)
    out.push({ cells: row, line: start })
  }
  return out.filter((r) => !(r.cells.length === 1 && r.cells[0]!.trim() === ""))
}
