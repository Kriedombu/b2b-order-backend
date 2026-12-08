// 잔재 검사 — package.json에 선언한 의존성이 모두 쓰이는가
//   dependencies: src · db · scripts · test의 코드(.ts · .mjs)에서 import한다
//   devDependencies: package.json scripts의 명령 · eslint.config.js · tsconfig.json · 코드 import 중 한 곳에 나온다
// 실패면 줄마다 이유를 쓰고 exit 1
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"

/** 명령 이름이 패키지 이름과 다른 도구 */
const BIN: Record<string, string> = { typescript: "tsc" }

const root = path.resolve(import.meta.dirname, "..")
const read = (file: string) => readFileSync(path.join(root, file), "utf8")

type Pkg = {
  name: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}
const pkg = JSON.parse(read("package.json")) as Pkg
const failures: string[] = []

function walk(dir: string): string[] {
  const full = path.join(root, dir)
  if (!existsSync(full)) return []
  return readdirSync(full, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(path.join(dir, entry.name))
      : [path.join(dir, entry.name)]
  )
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")

// 의존성이 모두 쓰인다. 코드는 .ts와 .mjs(타입 없이 Node가 바로 돌리는 스크립트)를 본다
const code = ["src", "db", "scripts", "test"]
  .flatMap(walk)
  .filter((file) => file.endsWith(".ts") || file.endsWith(".mjs"))
  .map(read)
  .join("\n")
const imported = (dep: string) =>
  new RegExp(`from "${escape(dep)}(/[^"]*)?"`).test(code)
for (const dep of Object.keys(pkg.dependencies ?? {}))
  if (!imported(dep))
    failures.push(
      `안 쓰는 의존성: ${dep} — src · db · scripts · test에서 import하지 않는다`
    )

const scripts = Object.values(pkg.scripts ?? {}).join("\n")
const toolConfig = [read("eslint.config.js"), read("tsconfig.json")].join("\n")
for (const dep of Object.keys(pkg.devDependencies ?? {})) {
  const used =
    dep === "@types/node"
      ? /"types":\s*\[[^\]]*"node"/.test(read("tsconfig.json"))
      : new RegExp(`\\b${escape(BIN[dep] ?? dep)}\\b`).test(scripts) ||
        toolConfig.includes(`"${dep}"`) ||
        imported(dep)
  if (!used)
    failures.push(
      `안 쓰는 개발 의존성: ${dep} — scripts · eslint.config.js · tsconfig.json · 코드 import에 없다`
    )
}

if (failures.length) {
  console.error(`✖ 잔재 검사 — ${pkg.name}`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exitCode = 1
} else {
  console.log(
    `✔ 잔재 검사 — ${pkg.name} · 의존성 ${Object.keys(pkg.dependencies ?? {}).length} · 개발 의존성 ${Object.keys(pkg.devDependencies ?? {}).length} 모두 쓰임`
  )
}
