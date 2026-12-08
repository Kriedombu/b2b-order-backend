// 데모 정각 되돌림(계약 밖 · POST /jobs/demo-reset — src/app.ts) — 매시 정각 Cloudflare Cron이 부른다(deploy/demo/worker · docs/데모-배포.md)
// 한 트랜잭션: 권고 잠금(여럿이 불러도 한 번) → 지울 사진 키 모으기 → 시드 + 관리자 시드 → 세션 두 표 · 미리 보기 표 비우기 → 체험 계정 비밀번호
// 커밋 뒤: 견본 사진 올리기 → 견본이 아닌 사진 파일 지우기(실패는 삭제 큐에 다시 넣고 넘어간다 — 다음 정각에 다시 모은다)
// 🔴 세션을 지우는 까닭: 시드가 계정 번호를 처음으로 되돌려(account_seq · admin_seq) 지난 시간 방문자의 쿠키가 다음 방문자의 새 가입 계정(같은 id)으로
//    로그인됐다(실측). sessions · admin_sessions에는 외래 키가 없다(0001 · 0004)
import type { Sql } from "postgres"

import { seedAdmin } from "./admin/seed.ts"
import {
  DEMO_ADMIN_EMAIL,
  DEMO_DEALER_ID,
  DEMO_DEPOSIT_HOLDER,
} from "./demo.ts"
import { logLine } from "./log.ts"
import { hashPassword } from "./password.ts"
import { putSeedImages, seedImageKeys, seedTx } from "./seed.ts"
import type { ImageStore } from "./storage.ts"

/** 되돌림 전용 권고 잠금 열쇠(마이그레이션 72_001 · 입금 기한 72_101 · 정리 72_102 · 플랫폼 72_103과 다른 수) */
const DEMO_RESET_LOCK = 72_104

export type DemoResetResult = {
  /** 지운 견본이 아닌 사진 키 수 · 지우지 못한 수 */
  removed: number
  failed: number
  /** 걸린 시간(밀리초 — 트랜잭션 + 사진) */
  ms: number
}

/** 되돌린다 — 다른 되돌림이 도는 중이면(잠금을 못 잡으면) null. password = 체험 계정 비밀번호(DEMO_PASSWORD) */
export async function demoReset(
  sql: Sql,
  store: ImageStore,
  password: string,
  t0 = Date.now()
): Promise<DemoResetResult | null> {
  const started = performance.now()
  const hash = await hashPassword(password)
  const seedKeys = seedImageKeys()
  const stale = await sql.begin(async (tx) => {
    const [lock] = await tx<{ ok: boolean }[]>`
      select pg_try_advisory_xact_lock(${DEMO_RESET_LOCK}::bigint) as ok`
    if (!lock?.ok) return null
    // 지울 사진 — 지금 붙어 있는 것 + 삭제 큐(유예 중)에서 견본이 아닌 키. 시드가 두 표를 비우므로 먼저 모은다
    const rows = await tx<{ key: string }[]>`
      select key from product_images union select key from image_delete_queue`
    const keys = rows.map((r) => r.key).filter((k) => !seedKeys.has(k))
    // 견본 거래처는 잠근 채로(배포 DB와 같이) 넣고 체험 거래처만 아래에서 연다
    await seedTx(tx, t0, { lockAccounts: true })
    await seedAdmin(tx)
    // 입금 계좌 예금주를 가상 회사로(관리자 화면에서 방문자가 바꾼 값을 되돌린다)
    await tx`update app_settings set deposit_holder = ${DEMO_DEPOSIT_HOLDER} where id = 1`
    // 지난 시간 방문자의 쿠키를 모두 끊는다(머리 주석 🔴)
    await tx`delete from sessions`
    await tx`delete from admin_sessions`
    // 관리자 미리 보기(상품 · 공급가 · 주문 CSV) — 방문자가 올린 파일 내용
    await tx`delete from product_uploads`
    await tx`delete from excel_uploads`
    // 체험 계정 — 로그인 잠금 풀기(로그인 실패 기록은 seedTx · seedAdmin이 비웠다) · 비밀번호를 DEMO_PASSWORD로
    const dealer = await tx`
      update accounts set password_hash = ${hash}, status = 'approved'
      where id = ${DEMO_DEALER_ID}`
    const admin = await tx`
      update admins set password_hash = ${hash}, status = 'active'
      where email = ${DEMO_ADMIN_EMAIL}`
    // 시드가 바뀌어 체험 계정이 없으면 데모가 열리지 않는다 — 되돌리고(던지면 ROLLBACK) 알린다
    if (dealer.count !== 1 || admin.count !== 1)
      throw new Error(
        `데모 되돌림 — 체험 계정이 시드에 없다(${DEMO_DEALER_ID} ${dealer.count} · ${DEMO_ADMIN_EMAIL} ${admin.count})`
      )
    return keys
  })
  if (stale === null) return null
  await putSeedImages(store)
  let failed = 0
  for (const key of stale) {
    try {
      await store.remove(key)
    } catch (error) {
      failed += 1
      // 삭제 큐에 다시 넣는다 — 다음 정각의 되돌림이 큐에서 다시 모은다(줄이 없으면 버킷에 고아로 남는다)
      await sql`insert into image_delete_queue (key, due_at, reason)
        values (${key}, now(), 'failed') on conflict (key) do nothing`
      logLine(
        "WARNING",
        `데모 되돌림 — 사진 ${key} 지우기 실패(삭제 큐에 남김 — 다음 정각에 다시) — ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  const ms = Math.round(performance.now() - started)
  logLine(
    "INFO",
    `데모 되돌림 — 사진 지움 ${stale.length - failed} · 실패 ${failed} · ${ms}ms`
  )
  return { removed: stale.length - failed, failed, ms }
}
