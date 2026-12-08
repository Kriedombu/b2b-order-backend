// PostgreSQL 도구(pg_dump · pg_restore)를 부르는 곳 하나 — 백업(scripts/db-backup.ts) · 복구 실연(scripts/db-restore-drill.ts)이 쓴다.
// 도구는 서버와 같은 큰 판(또는 더 새것)이어야 한다(pg_dump는 더 새 서버를 덤프하지 못한다).
//   PG_TOOLS=path   — PATH의 pg_dump · pg_restore(배포처 · 운영 기계에 클라이언트를 깔았을 때)
//   PG_TOOLS=docker — 서버와 같은 판 이미지(PG_IMAGE · 기본 compose.yaml과 같은 postgres:18.6)를 잠깐 띄워 쓴다. 기본값(PATH에 pg_dump가 없을 때)
//     리눅스는 --network host로 127.0.0.1에 닿고, 맥 · 윈도는 주소의 127.0.0.1 · localhost를 host.docker.internal로 바꿔 닿는다
// 주소의 비밀번호는 명령줄에 싣지 않고 PGPASSWORD로 넘긴다(프로세스 목록 · 로그에 남지 않게)
import { spawn, spawnSync } from "node:child_process"
import { createReadStream, createWriteStream } from "node:fs"
import { once } from "node:events"
import { finished } from "node:stream/promises"

export const PG_IMAGE = process.env.PG_IMAGE ?? "postgres:18.6"

type Mode = "path" | "docker"
function mode(): Mode {
  const set = process.env.PG_TOOLS
  if (set === "path" || set === "docker") return set
  return spawnSync("pg_dump", ["--version"]).status === 0 ? "path" : "docker"
}

/** 주소 → 비밀번호 뺀 주소 + 비밀번호(도커면 호스트도 바꾼다) */
function target(url: string, m: Mode) {
  const u = new URL(url)
  const password = decodeURIComponent(u.password)
  u.password = ""
  if (
    m === "docker" &&
    process.platform !== "linux" &&
    ["127.0.0.1", "localhost"].includes(u.hostname)
  )
    u.hostname = "host.docker.internal"
  return { url: u.toString(), password }
}

/** 도구 하나를 돌린다 — 표준 입력 · 출력을 파일에 잇는다. 실패면 stderr를 담아 던진다. url이 null이면 DB에 붙지 않는다(pg_restore --list) */
export async function pgTool(
  tool: "pg_dump" | "pg_restore" | "psql",
  args: string[],
  url: string | null,
  io: { stdinFile?: string; stdoutFile?: string }
): Promise<void> {
  const m = mode()
  const t = url ? target(url, m) : { url: null, password: "" }
  const full = t.url ? [...args, `--dbname=${t.url}`] : args
  const [cmd, cmdArgs] =
    m === "path"
      ? [tool, full]
      : [
          "docker",
          [
            "run",
            "--rm",
            "-i",
            ...(process.platform === "linux" ? ["--network", "host"] : []),
            "-e",
            "PGPASSWORD",
            PG_IMAGE,
            tool,
            ...full,
          ],
        ]
  const child = spawn(cmd, cmdArgs, {
    env: { ...process.env, PGPASSWORD: t.password },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let err = ""
  child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")))
  const out = io.stdoutFile ? createWriteStream(io.stdoutFile) : null
  if (out) child.stdout.pipe(out)
  else child.stdout.resume()
  if (io.stdinFile) createReadStream(io.stdinFile).pipe(child.stdin)
  else child.stdin.end()
  const [code] = (await once(child, "close")) as [number | null]
  // 프로세스가 끝나도 파일에 다 쓴 것은 아니다 — 덤프 크기를 재거나 올리기 전에 끝을 기다린다
  if (out) await finished(out)
  if (code !== 0)
    throw new Error(
      `${tool} 실패(exit ${code} · ${m}): ${err.trim().slice(0, 500)}`
    )
}
