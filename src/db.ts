// DB 연결 묶음(pool) — 프로세스에 하나. 질의는 postgres.js의 태그 템플릿(sql`…`)으로 쓴다 — 값은 자동으로 매개변수가 된다
// 트랜잭션은 sql.begin(async (tx) => …) — 안에서 던지면 ROLLBACK. 동시성은 DB가 지킨다(제약 · 행 잠금) — docs/adr/0001-concurrency-guarded-by-database.md
import postgres from "postgres"

import { loadConfig } from "./config.ts"

const { databaseUrl, dbConnectTimeout, dbPoolMax, dbPrepare } = loadConfig()

export const sql = postgres(databaseUrl, {
  // 닿지 않는 DB면 이 초만큼만 기다린다(기본 30초면 상태 확인 · 요청이 그만큼 멈춘다 — 설정 DB_CONNECT_TIMEOUT)
  connect_timeout: dbConnectTimeout,
  // 함수(Vercel) · 트랜잭션 풀러면 DB_POOL_MAX=3 — 문서 권고는 「Set the pool to 1 connection」(supabase.com/docs/guides/database/connecting-to-postgres)이나
  // 1이면 동시 요청에서 멈췄다(데모 실측 2026-11-17 · docs/데모-배포.md 9-1 5)
  max: dbPoolMax,
  // 이름 있는 준비 문장 — 트랜잭션 풀러(Supabase 6543)는 받지 않는다(DB_PREPARE=0 · src/config.ts). 기본은 켬(postgres.js 기본)
  prepare: dbPrepare,
  // 쉬는 연결은 닫는다(기본은 닫지 않는다 — 서비스 둘 × 대수만큼 쌓이면 작은 인스턴스의 연결 한도를 넘는다 · 운영과 스테이징이 같은 인스턴스)
  idle_timeout: 60,
  // NOTICE(「…, skipping」 등)는 조용히 — 필요하면 여기서 바꾼다
  onnotice: () => {},
})
