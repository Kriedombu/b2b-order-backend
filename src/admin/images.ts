// 어드민 상품 사진(계약 1.4.0 · 대표 1.5.0 — adminUploadProductImage · adminArrangeProductImages) — 어드민 레포의 목(lib/mock/images.ts)과 같은 판정 순서 · 문구 · 감사 요약
// 규칙은 src/images.ts(선행 큐 줄 · base · baseCover 비교 · 대표 · 삭제 큐). 여기는 본문 읽기 · 형식 · 용량 · 감사 기록 · 응답 모양
// 검토 상태(검토 모드에서만): photo_fail → 올리기 503(쓰지 않음) · conflict → 고치기 409 · error → 500
import type { Sql } from "postgres"

import {
  arrangeImages,
  coverFits,
  IMAGE_FILE_MAX,
  IMAGE_MAX,
  isJpeg,
  uploadImage,
} from "../images.ts"
import type { Reply } from "../reply.ts"
import { loadProducts } from "../shop/data.ts"
import { getStore, IMAGE_KEY_RE } from "../storage.ts"
import { type BizState, failure } from "./biz.ts"
import { badRequest, invalid, problem, record } from "./http.ts"
import { type AdminRow, actorOf } from "./platform.ts"

/** 본문 상한 — 두 파일 × 2MB + 여분(W2 판정 G12 · 1.14.0 — 4MiB + 64KiB = 4,259,840바이트로 Vercel 4.5MB 안). 넘으면 다 받지 않고 409 */
export const IMAGE_BODY_MAX = 2 * IMAGE_FILE_MAX + 64 * 1024

const notFound = (id: string) =>
  problem(
    404,
    "NOT_FOUND",
    "상품을 찾을 수 없습니다",
    `${id} 상품이 없습니다. 주소가 틀렸을 수 있습니다. 목록에서 다시 찾아 주십시오.`
  )
export const imageTooLarge = () =>
  problem(
    409,
    "IMAGE_INVALID",
    "사진이 너무 큽니다",
    `줄인 사진 한 장은 ${IMAGE_FILE_MAX / 1024 / 1024}MB까지입니다. 다른 사진으로 다시 올려 주십시오.`
  )
const notJpeg = () =>
  problem(
    409,
    "IMAGE_INVALID",
    "사진 형식이 아닙니다",
    "보낸 파일이 JPEG 사진이 아닙니다. JPG · PNG · WebP 사진을 선택해 다시 올려 주십시오."
  )
const storageDown = () =>
  problem(
    503,
    "STORAGE_UNAVAILABLE",
    "사진을 저장하지 못했습니다",
    "저장소에 쓰지 못해 사진이 붙지 않았습니다. 잠시 뒤 다시 올려 주십시오."
  )
const limitReached = () =>
  problem(
    409,
    "IMAGE_LIMIT",
    `사진이 이미 ${IMAGE_MAX}장입니다`,
    `상품당 사진은 ${IMAGE_MAX}장까지입니다. 하나를 뺀 뒤 다시 올려 주십시오.`
  )
const changed = () =>
  problem(
    409,
    "IMAGES_CHANGED",
    "다른 관리자가 사진을 바꿨습니다",
    "불러온 뒤 사진 목록이 바뀌었습니다. 다시 불러온 뒤 다시 해 주십시오."
  )

const target = (p: { id: string; sku: string; name: string }) => ({
  type: "product",
  id: p.id,
  label: `${p.sku} ${p.name}`,
})

/** POST /admin/products/{id}/images — 201 · 400 · 404 · 409 IMAGE_INVALID · IMAGE_LIMIT · IMAGES_CHANGED(replace) · 503 */
export async function uploadProductImage(
  sql: Sql,
  me: AdminRow,
  id: string,
  form: FormData | null,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const [p] = await loadProducts(sql, [id])
  if (!p) return notFound(id)
  const small = form?.get("small")
  const large = form?.get("large")
  const replaceRaw = form?.get("replace") ?? null
  if (
    !(small instanceof File) ||
    !(large instanceof File) ||
    (replaceRaw !== null && typeof replaceRaw !== "string")
  )
    return badRequest(
      "사진을 multipart 본문의 small · large 두 칸(JPEG)으로 보내 주십시오."
    )
  // replace는 계약 pattern(사진 키)만 — 빈 글은 「없음」(어드민 목과 같게)
  if (replaceRaw && !IMAGE_KEY_RE.test(replaceRaw))
    return badRequest(
      "바꿀 사진(replace)은 사진 키(i_로 시작하는 28자)로 보내 주십시오."
    )
  if (small.size > IMAGE_FILE_MAX || large.size > IMAGE_FILE_MAX)
    return imageTooLarge()
  const files = {
    small: new Uint8Array(await small.arrayBuffer()),
    large: new Uint8Array(await large.arrayBuffer()),
  }
  if (!isJpeg(files.small) || !isJpeg(files.large)) return notJpeg()
  if (st === "photo_fail") return storageDown()
  const replace = replaceRaw === "" ? null : replaceRaw
  const r = await uploadImage(sql, getStore(), {
    productId: id,
    files,
    replace,
    by: me.id,
    // 감사는 붙이기와 같은 트랜잭션(다른 상품 연산과 같게 — 감사 없이 붙은 사진이 남지 않게)
    audit: (tx, done) => {
      const n = done.images.findIndex((x) => x.key === done.key) + 1
      return record(
        tx,
        actorOf(me),
        "product.update",
        target(p),
        replace
          ? `사진 바꿈 — ${n}번째(모두 ${done.images.length}장)`
          : `사진 추가 — ${n}번째(모두 ${done.images.length}장)`
      )
    },
  })
  if (!r.ok)
    return r.error === "NOT_FOUND"
      ? notFound(id)
      : r.error === "IMAGE_LIMIT"
        ? limitReached()
        : r.error === "IMAGES_CHANGED"
          ? changed()
          : storageDown()
  return { status: 201, body: { images: r.images, cover: r.cover } }
}

const isKeys = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((k) => typeof k === "string")
const isKeyOrNull = (v: unknown): v is string | null =>
  v === null || typeof v === "string"

/** PATCH /admin/products/{id}/images — 200 · 400 · 404 · 409 IMAGES_CHANGED(목록 · 대표) · 422(키 · 대표 규칙) */
export async function arrangeProductImages(
  sql: Sql,
  me: AdminRow,
  id: string,
  body: unknown,
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const b = (body ?? {}) as {
    base?: unknown
    keys?: unknown
    cover?: unknown
    baseCover?: unknown
  }
  if (
    !body ||
    typeof body !== "object" ||
    !isKeys(b.base) ||
    !isKeys(b.keys) ||
    !isKeyOrNull(b.cover) ||
    !isKeyOrNull(b.baseCover)
  )
    return badRequest(
      "불러온 목록(base) · 최종 목록(keys)은 키 배열로, 불러온 대표(baseCover) · 최종 대표(cover)는 키나 null로 보내 주십시오."
    )
  const [p] = await loadProducts(sql, [id])
  if (!p) return notFound(id)
  const { base, keys, cover, baseCover } = b
  if (st === "conflict") return changed()
  // 판정 순서는 목과 같게: base · baseCover 불일치(409) → 겹침 · base 밖 키 · 대표 규칙(422)
  if (
    base.length !== p.images.length ||
    p.images.some((x, i) => x.key !== base[i]) ||
    p.cover !== baseCover
  )
    return changed()
  if (new Set(keys).size !== keys.length)
    return invalid([
      { field: "keys", message: "같은 사진이 두 번 들어 있습니다." },
    ])
  if (keys.some((k) => !base.includes(k)))
    return invalid([
      {
        field: "keys",
        message:
          "불러온 목록에 없는 사진이 있습니다. 새 사진은 올리기로만 붙습니다.",
      },
    ])
  if (!coverFits(keys, cover))
    return invalid([
      {
        field: "cover",
        message: keys.length
          ? "대표는 남는 사진 중 하나여야 합니다."
          : "사진을 모두 빼면 대표도 비워 주십시오.",
      },
    ])
  const r = await arrangeImages(sql, getStore(), {
    productId: id,
    base,
    baseCover,
    keys,
    cover,
    // 감사는 고치기와 같은 트랜잭션
    audit: async (tx, done) => {
      const said: string[] = []
      if (done.removed.length) said.push(`사진 뺌 ${done.removed.length}장`)
      if (done.reordered) said.push("사진 순서 바꿈")
      if (cover !== null && cover !== baseCover) said.push("대표 사진 바꿈")
      if (said.length)
        await record(
          tx,
          actorOf(me),
          "product.update",
          target(p),
          `${said.join(" · ")}(모두 ${keys.length}장)`
        )
    },
  })
  if (!r.ok)
    return r.error === "NOT_FOUND"
      ? notFound(id)
      : r.error === "IMAGES_CHANGED"
        ? changed()
        : invalid([
            { field: "keys", message: "사진 목록이 올바르지 않습니다." },
          ])
  return { status: 200, body: { images: r.images, cover: r.cover } }
}
