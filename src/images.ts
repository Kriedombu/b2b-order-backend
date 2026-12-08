// 상품 이미지 — 올리기 · 고치기(순서 · 대표 · 빼기) · 보기 · 정리 작업(docs/이미지-설계안.md §2-2 · 사용자 결정 2026-10-27)
// 규칙(docs/adr/0006-product-image-lifecycle.md): 서버가 정한 불변 키 · 순서는 최종 키 목록 전체를 한 트랜잭션에 · 참조를 지우는 트랜잭션 안에서 삭제 큐에 · 정리 작업이 유예 뒤 파일을 지운다 · 버킷 목록은 훑지 않는다
// 올리기는 「선행 큐 줄」: ① 큐에 새 키(지금 + 유예)를 먼저 커밋 ② 저장소에 쓰기 ③ 상품 줄을 잠그고 붙이며 그 큐 줄을 지운다 — 어느 단계에서 멈춰도 큐에 남아 지워진다(대기 상태 없음)
// 바꾸기(replace — W2 판정 G8)는 ③에서 옛 사진을 그 자리에서 빼고 큐로 — 올리기가 실패하면 옛 사진이 그대로 남는다
// 대표(1.5.0 — 순서와 따로): 상품마다 하나(마이그레이션 0009 부분 고유 색인) · 첫 사진은 대표 · 대표를 바꾸면 새 사진이 이어받음 · 사진이 있으면 늘 하나(상품 줄 잠금 안에서)
import type { ISql, Sql } from "postgres"

import { DAY, nowMs } from "./clock.ts"
import { logLine } from "./log.ts"
import { reportError } from "./sentry.ts"
import { type ImageFiles, type ImageStore, newImageKey } from "./storage.ts"

/** 상품당 최대 장수(사용자 결정 2026-10-27) — 마이그레이션 0008 check(자리 1 ~ 5)와 같다 */
export const IMAGE_MAX = 5
/** 한 파일(small · large 각각) 상한 2MB(2,097,152바이트) — W2 판정 G12 · 계약 1.14.0 나(4MB → 2MB — 두 파일이 한 요청이라 합이 Vercel 함수 본문 4.5MB 안) */
export const IMAGE_FILE_MAX = 2 * 1024 * 1024
/** 삭제 유예 — Cloud SQL 백업 · PITR 7일보다 길게(설계안 §1 ③) */
export const DELETE_GRACE_MS = 8 * DAY
/** 정리 작업 전용 권고 잠금 열쇠(마이그레이션 72_001 · 입금 기한 72_101과 다른 수) */
const SWEEP_LOCK = 72_102
/** 한 번에 지우는 키 수 — 넘으면 다음 차례 */
export const SWEEP_LIMIT = 200
export const SWEEP_EVERY_MS = 5 * 60_000

export type ProductImage = { key: string; small: string; large: string }
/** 한 상품의 사진(자리 순)과 대표 키 — 사진이 없으면 cover null */
export type ProductImages = { images: ProductImage[]; cover: string | null }
export type ImageKeys = { keys: string[]; cover: string | null }

export const toImage = (store: ImageStore, key: string): ProductImage => ({
  key,
  small: store.url(key, "small"),
  large: store.url(key, "large"),
})

/** JPEG인가 — 첫 세 바이트(FF D8 FF). 확장자 · content-type이 아니라 내용으로 판정 */
export const isJpeg = (b: Uint8Array) =>
  b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff

/** 상품들의 사진 키(자리 순) · 대표 키 */
export async function imageKeysOf(
  db: ISql,
  productIds: string[]
): Promise<Map<string, ImageKeys>> {
  const out = new Map<string, ImageKeys>(
    productIds.map((id) => [id, { keys: [], cover: null }])
  )
  if (!productIds.length) return out
  const rows = await db<{ product_id: string; key: string; cover: boolean }[]>`
    select product_id, key, cover from product_images
    where product_id = any(${productIds}::text[]) order by product_id, position`
  for (const r of rows) {
    const o = out.get(r.product_id)
    if (!o) continue
    o.keys.push(r.key)
    if (r.cover) o.cover = r.key
  }
  return out
}

/** 상품들의 사진(자리 순 · 주소까지) · 대표 키 */
export async function imagesOf(
  db: ISql,
  store: ImageStore,
  productIds: string[]
): Promise<Map<string, ProductImages>> {
  const keys = await imageKeysOf(db, productIds)
  return new Map(
    [...keys].map(([id, k]) => [
      id,
      { images: k.keys.map((key) => toImage(store, key)), cover: k.cover },
    ])
  )
}

const enqueue = (db: ISql, keys: string[], due: number, reason: string) =>
  keys.length
    ? db`insert into image_delete_queue (key, due_at, reason)
        select k, ${new Date(due)}, ${reason} from unnest(${keys}::text[]) as k
        on conflict (key) do update set due_at = excluded.due_at, reason = excluded.reason`
    : Promise.resolve()

export type UploadFailure =
  "NOT_FOUND" | "IMAGE_LIMIT" | "IMAGES_CHANGED" | "STORAGE_UNAVAILABLE"

/** 한 장 올리기 — replace가 있으면 그 자리에(장수 그대로), 없으면 끝에(5장이면 IMAGE_LIMIT).
 *  형식 · 용량은 부르는 쪽(HTTP)이 먼저 본다. 상품 · 장수 · 바꿀 키는 쓰기 전에 한 번, 붙일 때 잠그고 다시 본다 */
export async function uploadImage(
  sql: Sql,
  store: ImageStore,
  input: {
    productId: string
    files: ImageFiles
    replace?: string | null
    by: string
    /** 붙인 트랜잭션 안에서 부른다(감사 기록 — 던지면 붙이기도 되돌린다) */
    audit?: (
      tx: ISql,
      done: { key: string } & ProductImages
    ) => Promise<unknown>
  }
): Promise<
  | ({ ok: true; key: string } & ProductImages)
  | { ok: false; error: UploadFailure }
> {
  const { productId, files, by } = input
  const replace = input.replace ?? null
  const before = await checkSlot(sql, productId, replace)
  if (before) return { ok: false, error: before }

  // ① 선행 큐 줄 — 이 줄이 커밋된 뒤에만 파일을 쓴다(파일만 있고 어디에도 없는 키가 생기지 않게 — ⑧)
  const key = newImageKey()
  const now = await nowMs(sql)
  await enqueue(sql, [key], now + DELETE_GRACE_MS, "upload")

  // ② 저장소 — 실패하면 큐 줄을 「지금 지움」으로 돌린다(반쯤 쓴 파일도 정리 작업이 지운다)
  try {
    await store.put(key, files)
  } catch (error) {
    logLine(
      "ERROR",
      `이미지 저장 실패 ${key} — ${error instanceof Error ? error.message : String(error)}`
    )
    reportError(error)
    await sql`update image_delete_queue set due_at = ${new Date(now)}, reason = 'failed' where key = ${key}`
    return { ok: false, error: "STORAGE_UNAVAILABLE" }
  }

  // ③ 붙이기 — 상품 줄 잠금 → 다시 검사 → 큐 줄을 지운다(1줄이 아니면 정리 작업이 이미 가져감) → 넣기
  return sql.begin(async (tx) => {
    const locked =
      await tx`select id from products where id = ${productId} for update`
    if (!locked.length)
      return { ok: false as const, error: "NOT_FOUND" as const }
    const again = await checkSlot(tx, productId, replace)
    if (again) return { ok: false as const, error: again }
    const taken =
      await tx`delete from image_delete_queue where key = ${key} and reason = 'upload'`
    if (taken.count !== 1)
      return { ok: false as const, error: "STORAGE_UNAVAILABLE" as const }
    const at = await nowMs(tx)
    let position: number
    let cover: boolean
    if (replace) {
      // 바꾼 사진이 대표였으면 새 사진이 이어받는다(옛 줄을 먼저 지워 대표 색인이 겹치지 않게)
      const [old] = await tx<{ position: number; cover: boolean }[]>`
        delete from product_images where key = ${replace} and product_id = ${productId}
        returning position, cover`
      position = old!.position
      cover = old!.cover
      await enqueue(tx, [replace], at + DELETE_GRACE_MS, "detached")
    } else {
      // 끝에 붙인다 · 대표가 없으면(첫 사진) 대표
      const [n] = await tx<{ n: number; covered: boolean }[]>`
        select count(*)::int as n, coalesce(bool_or(cover), false) as covered
        from product_images where product_id = ${productId}`
      position = n!.n + 1
      cover = !n!.covered
    }
    await tx`insert into product_images ${tx({
      key,
      product_id: productId,
      position,
      cover,
      created_by: by,
      created_at: new Date(at),
    })}`
    const after = (await imagesOf(tx, store, [productId])).get(productId)!
    await input.audit?.(tx, { key, ...after })
    return { ok: true as const, key, ...after }
  })
}

/** 붙일 자리가 있는가 — 상품 없음 · 바꿀 키가 이 상품에 없음(다른 관리자가 먼저 바꿈) · 5장 */
async function checkSlot(
  db: ISql,
  productId: string,
  replace: string | null
): Promise<UploadFailure | null> {
  const [p] = await db<{ n: number; has: boolean }[]>`
    select (select count(*)::int from product_images where product_id = p.id) as n,
      exists(select 1 from product_images where product_id = p.id and key = ${replace ?? ""}) as has
    from products p where p.id = ${productId}`
  if (!p) return "NOT_FOUND"
  if (replace) return p.has ? null : "IMAGES_CHANGED"
  return p.n >= IMAGE_MAX ? "IMAGE_LIMIT" : null
}

/** 대표 규칙 — keys가 있으면 그 안의 키 하나 · keys가 비면 null(서버는 대표를 고르지 않고 검사만) */
export const coverFits = (keys: string[], cover: string | null) =>
  keys.length ? cover !== null && keys.includes(cover) : cover === null

/** 고치기 — base · baseCover(화면이 불러온 목록 · 대표)가 지금과 같을 때만, keys(최종 순서) · cover(최종 대표)로 다시 쓴다.
 *  keys ⊆ base(새 키는 올리기로만 들어온다) · 겹침 없음 · cover는 keys 안(비면 null). 빠진 키는 같은 트랜잭션에서 큐로 */
export async function arrangeImages(
  sql: Sql,
  store: ImageStore,
  input: {
    productId: string
    base: string[]
    baseCover: string | null
    keys: string[]
    cover: string | null
    /** 고친 트랜잭션 안에서 부른다(감사 기록 — 던지면 고치기도 되돌린다) */
    audit?: (
      tx: ISql,
      done: { removed: string[]; reordered: boolean } & ProductImages
    ) => Promise<unknown>
  }
): Promise<
  | ({ ok: true; removed: string[]; reordered: boolean } & ProductImages)
  | { ok: false; error: "NOT_FOUND" | "IMAGES_CHANGED" | "INVALID" }
> {
  const { productId, base, baseCover, keys, cover } = input
  if (
    new Set(keys).size !== keys.length ||
    keys.some((k) => !base.includes(k)) ||
    !coverFits(keys, cover)
  )
    return { ok: false, error: "INVALID" }
  return sql.begin(async (tx) => {
    const locked =
      await tx`select id from products where id = ${productId} for update`
    if (!locked.length)
      return { ok: false as const, error: "NOT_FOUND" as const }
    const now = (await imageKeysOf(tx, [productId])).get(productId)!
    if (
      now.keys.length !== base.length ||
      now.keys.some((k, i) => k !== base[i]) ||
      now.cover !== baseCover
    )
      return { ok: false as const, error: "IMAGES_CHANGED" as const }
    const removed = base.filter((k) => !keys.includes(k))
    if (removed.length) {
      await tx`delete from product_images where product_id = ${productId} and key = any(${removed}::text[])`
      await enqueue(
        tx,
        removed,
        (await nowMs(tx)) + DELETE_GRACE_MS,
        "detached"
      )
    }
    // 자리 다시 쓰기 — 한 문장(같은 자리 제약은 커밋 때 검사)
    if (keys.length)
      await tx`update product_images p set position = v.n
        from unnest(${keys}::text[]) with ordinality as v(key, n)
        where p.key = v.key and p.product_id = ${productId}`
    // 대표 — 옛 대표를 먼저 끄고 새 대표를 켠다(두 문장 · 대표 색인은 문장마다 검사)
    if (cover !== null && cover !== now.cover) {
      await tx`update product_images set cover = false where product_id = ${productId} and cover`
      await tx`update product_images set cover = true where product_id = ${productId} and key = ${cover}`
    }
    const kept = base.filter((k) => keys.includes(k))
    const reordered = kept.some((k, i) => k !== keys[i])
    const after = (await imagesOf(tx, store, [productId])).get(productId)!
    await input.audit?.(tx, { ...after, removed, reordered })
    return { ok: true as const, ...after, removed, reordered }
  })
}

/** 정리 작업 한 번 — 기한 지난 큐 줄의 파일을 지우고 줄을 지운다. 파일 삭제가 실패한 줄은 남아 다음 차례에.
 *  여럿이 떠도 한 번에 하나(권고 잠금 · 못 잡으면 건너뜀) */
export async function sweepImages(
  sql: Sql,
  store: ImageStore,
  limit = SWEEP_LIMIT
): Promise<{ deleted: number; failed: number }> {
  return sql.begin(async (tx) => {
    const [got] = await tx<{ ok: boolean }[]>`
      select pg_try_advisory_xact_lock(${SWEEP_LOCK}::bigint) as ok`
    if (!got?.ok) return { deleted: 0, failed: 0 }
    const now = await nowMs(tx)
    const due = await tx<{ key: string }[]>`
      select key from image_delete_queue where due_at <= ${new Date(now)}
      order by due_at, key limit ${limit} for update skip locked`
    const done: string[] = []
    let failed = 0
    for (const { key } of due) {
      try {
        await store.remove(key)
        done.push(key)
      } catch (error) {
        failed++
        logLine(
          "ERROR",
          `이미지 지우기 실패 ${key} — ${error instanceof Error ? error.message : String(error)}`
        )
        reportError(error)
      }
    }
    if (done.length)
      await tx`delete from image_delete_queue where key = any(${done}::text[])`
    return { deleted: done.length, failed }
  })
}

/** 한 번 돌리고 운영 로그 한 줄(지움 · 실패가 있을 때만) — 주기 실행과 예약 작업 주소(POST /jobs/sweep — src/app.ts)가 함께 쓴다 */
export async function sweepOnce(sql: Sql, store: ImageStore) {
  const r = await sweepImages(sql, store)
  if (r.deleted || r.failed)
    logLine(
      r.failed ? "WARNING" : "INFO",
      `이미지 정리 — 지움 ${r.deleted} · 실패 ${r.failed}`
    )
  return r
}

/** 주기 실행 — 시작하자마자 한 번, 그 뒤 5분마다(입금 기한 작업과 같은 꼴 — src/shop/jobs.ts). 끝낼 때 stop()을 부른다 */
export function startImageSweep(
  sql: Sql,
  store: ImageStore,
  every = SWEEP_EVERY_MS
) {
  let running: Promise<void> | null = null
  const tick = () => {
    running ??= sweepOnce(sql, store)
      .then(() => {})
      .catch((error: unknown) => {
        logLine(
          "ERROR",
          `이미지 정리 실패 — ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        )
        reportError(error)
      })
      .finally(() => {
        running = null
      })
  }
  tick()
  const timer = setInterval(tick, every)
  return async () => {
    clearInterval(timer)
    await running
  }
}
