// 사본 검사 — 이 레포가 사용자 웹 레포에서 받아 쓰는 사본(시드 · 견본 그림 · 거절 문구)이 원본과 같은가(원본은 사용자 웹 — 계약만 이 레포가 원본)
//   db/seed/data.json   = 사용자 웹 lib/mock/fixtures/data.json(목 데이터 = 백엔드 시드 — 바이트까지 같다)
//   db/seed/images/     = 사용자 웹 public/mock-images/(견본 그림 — 파일 목록 · 바이트까지 같다 · 상품 이미지 1.4.0)
//   src/messages.ts     = 사용자 웹 lib/api/messages.ts(거절 문구 원본) — import 경로만 ./contract-types.ts로 바꾸고 머리 세 줄(사본 표시 · 검사 끔)을 더한 것
// 원본 레포는 WEB_ORIGIN(없으면 형제 레포 ../b2b-order-web). 원본이 없는 기계(CI 등)면 건너뛰고 그렇다고 쓴다
// 다르면 첫 다른 줄을 쓰고 exit 1 — 원본을 다시 복사한다(README 「레포 셋」 · docs/adr/0005-single-openapi-contract.md)
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const web = process.env.WEB_ORIGIN ?? path.join(root, "../b2b-order-web")

/** src/messages.ts 머리 — 이 세 줄 뒤가 원본(import 경로만 바꿈)과 같아야 한다 */
export const MESSAGES_HEAD = 3
const messagesFrom = (origin: string) =>
  origin.replace('from "@/lib/api/types"', 'from "./contract-types.ts"')

if (!existsSync(web)) {
  console.log(`✔ 사본 검사 건너뜀 — 원본 레포가 없다: ${web}`)
  process.exit(0)
}

const failures: string[] = []
const firstDiff = (a: string, b: string) => {
  const x = a.split("\n")
  const y = b.split("\n")
  const i = x.findIndex((line, n) => line !== y[n])
  return i < 0 ? x.length : i
}

const seed = readFileSync(path.join(root, "db/seed/data.json"))
const fixture = readFileSync(path.join(web, "lib/mock/fixtures/data.json"))
if (!seed.equals(fixture))
  failures.push(
    `db/seed/data.json ≠ 사용자 웹 lib/mock/fixtures/data.json(줄 ${firstDiff(seed.toString(), fixture.toString()) + 1}) — cp로 다시 받는다`
  )

/** 폴더 안 파일(상대 경로 · 정렬) */
const filesUnder = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
        .sort()
    : []
const ours = path.join(root, "db/seed/images")
const theirs = path.join(web, "public/mock-images")
const a = filesUnder(ours)
const b = filesUnder(theirs)
const only = [
  ...a.filter((f) => !b.includes(f)).map((f) => `이쪽에만 ${f}`),
  ...b.filter((f) => !a.includes(f)).map((f) => `원본에만 ${f}`),
]
const changed = a.filter(
  (f) =>
    b.includes(f) &&
    !readFileSync(path.join(ours, f)).equals(readFileSync(path.join(theirs, f)))
)
if (only.length || changed.length)
  failures.push(
    `db/seed/images ≠ 사용자 웹 public/mock-images — ${[...only, ...changed.map((f) => `다름 ${f}`)].slice(0, 5).join(" · ")} — 폴더를 다시 복사한다`
  )

const copy = readFileSync(path.join(root, "src/messages.ts"), "utf8")
  .split("\n")
  .slice(MESSAGES_HEAD)
  .join("\n")
const want = messagesFrom(
  readFileSync(path.join(web, "lib/api/messages.ts"), "utf8")
)
if (copy !== want)
  failures.push(
    `src/messages.ts(머리 ${MESSAGES_HEAD}줄 뒤) ≠ 사용자 웹 lib/api/messages.ts(줄 ${firstDiff(copy, want) + 1 + MESSAGES_HEAD}) — 원본을 다시 복사한다(import 경로만 바꿈)`
  )

if (failures.length) {
  console.error(`✖ 사본 검사 — 원본 ${web}`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exitCode = 1
} else
  console.log(
    `✔ 사본 검사 — 시드 = 목 데이터(바이트) · 견본 그림 ${a.length}파일 · 문구 = lib/api/messages.ts(원본 ${web})`
  )
