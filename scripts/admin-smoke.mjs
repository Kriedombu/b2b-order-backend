/* global process, console */
// 어드민 판정 표(연기 시험 — 어드민 레포 scripts/smoke-api.mjs · 잠김)를 백엔드 직접으로 돈다(W5 A4 — 개발 도구 · 게이트 아님)
//   그 파일을 고치지 않는다 — 그 파일이 부르는 ./lib/server.mjs(Next를 띄움) 하나만 Node 모듈 훅으로 「FLOW_BASE를 돌려주는 조각」으로 바꿔 끼운다
//   화면 주소 줄(307 → /login)과 검토 상태 머리글(x-review-state) 줄은 Next 어드민의 몫이라 백엔드 직접에서는 빨강이 맞다 — 그 줄 이름을 따로 센다
// 사용: 백엔드를 REVIEW_MODE=1로 띄우고 FLOW_BASE=http://127.0.0.1:18081 node scripts/admin-smoke.mjs
// 어드민 레포는 ADMIN_ORIGIN(없으면 형제 ../b2b-order-admin) — 읽기만 · 그 폴더를 작업 폴더로 돈다(계약 사본 · node_modules)
import { existsSync } from "node:fs"
import { register } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

const root = path.resolve(import.meta.dirname, "..")
const adminRepo =
  process.env.ADMIN_ORIGIN ?? path.join(root, "../b2b-order-admin")
if (!existsSync(path.join(adminRepo, "scripts/smoke-api.mjs"))) {
  console.error(`어드민 레포가 없다: ${adminRepo}`)
  process.exit(2)
}
process.env.FLOW_BASE ??= "http://127.0.0.1:18081"
const stub = `data:text/javascript,${encodeURIComponent(
  "export async function startServer(){return {base: process.env.FLOW_BASE.replace(/\\/+$/, ''), stop(){}}}"
)}`
const hooks = `data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === "./lib/server.mjs" && (context.parentURL ?? "").endsWith("/scripts/smoke-api.mjs"))
    return { url: ${JSON.stringify(stub)}, shortCircuit: true }
  return next(specifier, context)
}`)}`
register(hooks)
process.chdir(adminRepo)
await import(pathToFileURL(path.join(adminRepo, "scripts/smoke-api.mjs")).href)
