// 시험 도우미 — 시험은 개발 DB가 아니라 시험 DB(.env의 TEST_DATABASE_URL)에 붙는다
// src/db.ts는 불러오는 순간 DATABASE_URL로 연결 묶음을 만든다. 그래서 주소를 먼저 바꾸고 동적으로 불러온다 —
// 시험 파일은 src/db.ts · app.ts · server.ts를 정적으로 import하지 않는다(eslint.config.js가 막는다)
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after } from "node:test"

export async function useTestDb() {
  const url = process.env.TEST_DATABASE_URL
  if (!url)
    throw new Error("TEST_DATABASE_URL이 없다 — .env.example을 .env로 복사한다")
  process.env.DATABASE_URL = url
  // 시험은 실제 토스를 부르지 않는다 — 가짜 결제사(TOSS_API_BASE = 127.0.0.1)를 띄운 시험만 키를 쓴다. 그 밖은 .env에 키가 있어도 지운다
  // (1.8.0부터 입금 기한 작업 · 거래처 바로 취소가 카드 주문을 결제사에 조회한다 — 키가 남으면 시드의 카드 주문으로 실제 토스를 부른다)
  if (!(process.env.TOSS_API_BASE ?? "").startsWith("http://127.0.0.1:"))
    delete process.env.TOSS_SECRET_KEY
  // 이미지 저장소(fs)는 시험마다 임시 폴더 — 레포의 .storage(로컬 개발)를 건드리지 않는다
  process.env.STORAGE_DIR ??= mkdtempSync(path.join(tmpdir(), "img-test-"))
  const { sql } = await import("../src/db.ts")
  const { migrate } = await import("../db/migrate.ts")
  await migrate(sql)
  after(() => sql.end())
  const { app } = await import("../src/app.ts")
  return { sql, app }
}
