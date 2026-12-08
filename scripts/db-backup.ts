// 백업 — DATABASE_URL의 DB를 덤프 파일 하나로(pg_dump custom 형식 · 소유자 · 권한 정보 뺌 — 다른 계정의 DB에 복원할 수 있게).
// 운영: 배포처의 예약 실행(하루 한 번 — RPO 24시간)으로 돌리고 덤프는 DB와 다른 곳에 둔다(docs/운영-백업.md). 덤프 파일은 git에 넣지 않는다(backups/ — .gitignore)
// BACKUP_BUCKET이 있으면 덤프를 그 GCS 버킷의 <DB 이름>/<파일 이름>으로 올리고 로컬 파일은 지운다(Cloud Run Job — 실행 계정 신원 · 컨테이너 디스크는 메모리다).
//   보관 기간은 버킷 수명 규칙(deploy/ — 사진 삭제 유예 8일보다 짧게: 지난 덤프가 이미 지운 사진을 가리키지 않게 — 이미지 검토 §5-9)
// BACKUP_SCHEMA=public이면 그 스키마만(Supabase — 배포처 전용 스키마 · 확장은 일반 PostgreSQL에 복원되지 않는다 · docs/운영-백업.md)
// 사용: pnpm db:backup [출력 경로] — 없으면 backups/<DB 이름>-<날짜시각>.dump(버킷에 올릴 때는 임시 폴더)
import { mkdirSync, statSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { metadataToken } from "../src/storage.ts"
import { runJob } from "./lib-job.ts"
import { pgTool } from "./lib-pg-tools.ts"

/** 덤프할 스키마 하나(BACKUP_SCHEMA) — 없으면 DB 전체. 꼴이 틀리면 멈춘다
 *  Supabase처럼 배포처 전용 스키마(auth · storage · realtime …)와 확장이 함께 있는 DB는 전체 덤프를 일반 PostgreSQL에 복원할 수 없어 앱 표(public)만 뜬다 */
export function schemaOf(env: NodeJS.ProcessEnv): string | undefined {
  const s = env.BACKUP_SCHEMA
  if (!s) return undefined
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s))
    throw new Error(`BACKUP_SCHEMA 꼴이 틀렸다: ${s}`)
  return s
}

export async function backup(
  url: string,
  out?: string,
  opts: { schema?: string } = {}
): Promise<{ file: string; bytes: number; ms: number }> {
  const file = out ?? path.join("backups", dumpName(url))
  mkdirSync(path.dirname(file), { recursive: true })
  const started = Date.now()
  await pgTool(
    "pg_dump",
    [
      "--format=custom",
      "--no-owner",
      "--no-acl",
      ...(opts.schema ? [`--schema=${opts.schema}`] : []),
    ],
    url,
    { stdoutFile: file }
  )
  return { file, bytes: statSync(file).size, ms: Date.now() - started }
}

const dbName = (url: string) => new URL(url).pathname.slice(1) || "db"
/** <DB 이름>-<날짜시각>.dump(UTC) */
const dumpName = (url: string) =>
  `${dbName(url)}-${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}.dump`

/** 덤프 파일 하나를 GCS 버킷에(JSON API 단순 올리기) — 같은 이름이 있으면 실패(덮어쓰지 않는다 · ifGenerationMatch=0) */
export async function uploadDump(
  file: string,
  bucket: string,
  object: string,
  opts: { fetch?: typeof fetch; token?: () => Promise<string> } = {}
): Promise<{ object: string; ms: number }> {
  const f = opts.fetch ?? fetch
  const token = opts.token ?? metadataToken(f)
  const started = Date.now()
  const res = await f(
    `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(object)}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${await token()}`,
        "content-type": "application/octet-stream",
      },
      body: await readFile(file),
    }
  )
  if (!res.ok) throw new Error(`덤프 올리기 실패 ${res.status}`)
  return { object, ms: Date.now() - started }
}

if (import.meta.main) {
  await runJob("백업", async () => {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error("DATABASE_URL이 없다")
    const bucket = process.env.BACKUP_BUCKET || undefined
    const schema = schemaOf(process.env)
    if (bucket) {
      const dir = await mkdtemp(path.join(tmpdir(), "backup-"))
      try {
        const r = await backup(url, path.join(dir, dumpName(url)), { schema })
        const u = await uploadDump(
          r.file,
          bucket,
          `${dbName(url)}/${path.basename(r.file)}`
        )
        console.log(
          `✔ 백업 gs://${bucket}/${u.object} · ${r.bytes}바이트 · 덤프 ${r.ms}ms · 올리기 ${u.ms}ms`
        )
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    } else {
      const r = await backup(url, process.argv[2], { schema })
      console.log(
        `✔ 백업 ${r.file} · ${r.bytes}바이트 · ${r.ms}ms${schema ? ` · 스키마 ${schema}만` : ""}`
      )
    }
  })
}
