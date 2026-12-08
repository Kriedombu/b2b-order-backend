/* global process, console -- Node 스크립트(.mjs) */
// 검증 세션용 임시 관리자(스테이징 전용) — 검증 세션은 gcloud를 쓸 수 없어 구현 쪽이 열어 준다. 실행마다 무작위 · 해시만 일회성 Job으로 · 평문은 그 세션 입력 폴더의 600 파일에만(화면 · 로그 · 대화에 찍지 않음)
// 사용: node deploy/verify-account.mjs open <A|B|C|D|H> <파일 경로> · node deploy/verify-account.mjs close
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

import { hashPassword } from "../src/password.ts"

const root = path.resolve(import.meta.dirname, "..")
const project = readFileSync(path.join(root, "deploy/local.env"), "utf8").match(
  /^PROJECT_ID=(.+)$/m
)?.[1]
const IDS = { A: "U-9101", B: "U-9102", C: "U-9103", D: "U-9104", H: "U-9105" }
function dbOnce(body) {
  const code = `import { sql } from "./src/db.ts"\ntry { ${body} } finally { await sql.end() }`
  execFileSync(
    "gcloud",
    [
      "run",
      "jobs",
      "execute",
      "b2b-stg-ops",
      "--region=asia-northeast3",
      "--wait",
      "--quiet",
      `--args=^@@^--input-type=module@@-e@@${code}`,
      `--project=${project}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  )
}
const [command, who, file] = process.argv.slice(2)
if (command === "open") {
  const id = IDS[who]
  if (!id || !file) throw new Error("사용: open <A|B|C|D|H> <파일 경로>")
  const email = `verify-${who.toLowerCase()}@example.invalid`
  const password = randomBytes(24).toString("base64url")
  const hash = await hashPassword(password)
  dbOnce(`await sql\`insert into admins (id, name, email, role, status, created_at, password_hash, sample)
    values (\${"${id}"}, \${"검증 ${who}"}, \${"${email}"}, 'super_admin', 'active', now(), \${"${hash}"}, false)
    on conflict (id) do update set status = 'active', password_hash = excluded.password_hash\``)
  writeFileSync(file, `이메일: ${email}\n비밀번호: ${password}\n`, {
    mode: 0o600,
  })
  console.log(`✔ 검증 ${who} 임시 관리자 ${id} 열림 — 값은 파일에만`)
} else if (command === "close") {
  dbOnce(`await sql\`update admins set status = 'disabled', password_hash = null where id in ('U-9101', 'U-9102', 'U-9103', 'U-9104', 'U-9105')\`
    await sql\`delete from admin_sessions where admin_id in ('U-9101', 'U-9102', 'U-9103', 'U-9104', 'U-9105')\``)
  console.log("✔ 검증 임시 관리자 잠금")
} else throw new Error("사용: open <A|B|C|D|H> <파일> · close")
