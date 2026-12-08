// 사진 정리 한 번(삭제 큐 — src/images.ts) — 매일 덤프 작업 끝에 돈다(Cloud Run Job: 덤프가 성공한 뒤에만 — 사진 설계 ④ 「크론(매일 백업 작업 끝)」).
// 한 번에 SWEEP_LIMIT개씩 · 다 지울 때까지(상한 20번). 설정은 서버와 같다(STORAGE=gcs · IMAGE_BUCKET — src/config.ts)
// 사용: node --env-file-if-exists=.env scripts/image-sweep.ts
import { sql } from "../src/db.ts"
import { SWEEP_LIMIT, sweepOnce } from "../src/images.ts"
import { getStore } from "../src/storage.ts"
import { runJob } from "./lib-job.ts"

await runJob("사진 정리", async () => {
  let deleted = 0
  let failed = 0
  try {
    for (let i = 0; i < 20; i++) {
      const r = await sweepOnce(sql, getStore())
      deleted += r.deleted
      failed += r.failed
      if (r.deleted < SWEEP_LIMIT) break
    }
  } finally {
    await sql.end()
  }
  console.log(`✔ 사진 정리 — 지움 ${deleted} · 실패 ${failed}`)
  if (failed) throw new Error(`사진 정리 — 지우지 못한 파일 ${failed}개`)
})
