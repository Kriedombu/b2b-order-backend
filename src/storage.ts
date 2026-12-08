// 이미지 저장소 — 올리기 · 지우기 · 공개 주소를 이 모듈 하나로 감춘다(docs/이미지-설계안.md §2-4 · docs/adr/0006-product-image-lifecycle.md — 저장소를 바꿔도 여기만)
// 어댑터 넷: fs(로컬 개발 · 검토 · 게이트 — 백엔드 /media가 내준다) · gcs(GCP 배포 — Cloud Run 서비스 계정 신원 · 새 의존성 없이 JSON API) ·
//   supabase(데모 — Supabase Storage REST · 비밀 키 · 새 의존성 없이 fetch) · 메모리(시험 — 실패 주입)
// 파일은 키 하나에 크기 둘(small · large JPEG — 어드민 브라우저가 줄여 올린다) · 이름 p/<키>/<크기>.jpg
// 불변 키라 캐시는 1년 immutable — 교체는 새 키다
import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import { loadConfig } from "./config.ts"

export const IMAGE_SIZES = ["small", "large"] as const
export type ImageSize = (typeof IMAGE_SIZES)[number]
export type ImageFiles = Record<ImageSize, Uint8Array>

/** 키 꼴 — 계약 ProductImage.key · 마이그레이션 0008 check와 같다 */
export const IMAGE_KEY_RE = /^i_[a-z2-7]{26}$/
export const CACHE_CONTROL = "public, max-age=31536000, immutable"

export const objectName = (key: string, size: ImageSize) =>
  `p/${key}/${size}.jpg`

/** 새 키 — 무작위 16바이트를 base32(RFC 4648 소문자 · 채움 없음) 26자로 */
export function newImageKey(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
  const bytes = randomBytes(16)
  let bits = 0
  let value = 0
  let out = ""
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31]
  return `i_${out}`
}

export interface ImageStore {
  /** 크기 둘을 쓴다 — 하나라도 실패하면 던진다(부른 쪽이 큐 줄로 남긴다) */
  put(key: string, files: ImageFiles): Promise<void>
  /** 크기 둘을 지운다 — 이미 없으면 성공 */
  remove(key: string): Promise<void>
  /** 브라우저가 받는 절대 주소 */
  url(key: string, size: ImageSize): string
}

/** 로컬 디스크 — dir/p/<키>/<크기>.jpg. 쓰기는 임시 이름에 쓴 뒤 바꿔 반쯤 쓴 파일이 보이지 않게 */
export function fsStore(dir: string, publicBase: string) {
  const file = (key: string, size: ImageSize) =>
    path.join(dir, objectName(key, size))
  return {
    async put(key: string, files: ImageFiles) {
      await mkdir(path.join(dir, "p", key), { recursive: true })
      for (const size of IMAGE_SIZES) {
        const tmp = `${file(key, size)}.tmp-${process.pid}`
        await writeFile(tmp, files[size])
        await rename(tmp, file(key, size))
      }
    },
    async remove(key: string) {
      await rm(path.join(dir, "p", key), { recursive: true, force: true })
    },
    url: (key: string, size: ImageSize) =>
      `${publicBase}/${objectName(key, size)}`,
    /** /media가 읽는다 — 없으면 null */
    async read(key: string, size: ImageSize): Promise<Buffer | null> {
      try {
        return await readFile(file(key, size))
      } catch {
        return null
      }
    },
  }
}

type Fetch = typeof fetch

/** Cloud Run 메타데이터 서버의 서비스 계정 토큰(키 파일 없음) — 만료 60초 전까지 다시 쓴다. 사진 저장소 · 덤프 올리기(scripts/db-backup.ts)가 쓴다 */
export function metadataToken(f: Fetch = fetch): () => Promise<string> {
  let cached: { token: string; until: number } | null = null
  return async () => {
    if (cached && Date.now() < cached.until) return cached.token
    const res = await f(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      { headers: { "Metadata-Flavor": "Google" } }
    )
    if (!res.ok) throw new Error(`메타데이터 토큰 실패 ${res.status}`)
    const body = (await res.json()) as {
      access_token: string
      expires_in: number
    }
    cached = {
      token: body.access_token,
      until: Date.now() + (body.expires_in - 60) * 1000,
    }
    return cached.token
  }
}

/** GCS — JSON API를 fetch로 부른다. 신원은 Cloud Run 메타데이터 서버의 서비스 계정 토큰(키 파일 없음).
 *  올리기는 multipart/related(메타데이터 — 형식 · 캐시 — 와 바이트를 한 요청에) · 지우기는 404도 성공.
 *  인증 세부는 W7 배포에서 실측한다(설계안 §6) — 시험은 요청 모양만 본다 */
export function gcsStore(opts: {
  bucket: string
  publicBase: string
  fetch?: Fetch
  token?: () => Promise<string>
}) {
  const f = opts.fetch ?? fetch
  const token = opts.token ?? metadataToken(f)
  const bucket = encodeURIComponent(opts.bucket)
  return {
    async put(key: string, files: ImageFiles) {
      for (const size of IMAGE_SIZES) {
        const boundary = `b${randomBytes(12).toString("hex")}`
        const meta = JSON.stringify({
          name: objectName(key, size),
          contentType: "image/jpeg",
          cacheControl: CACHE_CONTROL,
        })
        const body = Buffer.concat([
          Buffer.from(
            `--${boundary}\r\ncontent-type: application/json; charset=utf-8\r\n\r\n${meta}\r\n--${boundary}\r\ncontent-type: image/jpeg\r\n\r\n`
          ),
          Buffer.from(files[size]),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ])
        const res = await f(
          `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=multipart`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${await token()}`,
              "content-type": `multipart/related; boundary=${boundary}`,
            },
            body,
          }
        )
        if (!res.ok) throw new Error(`GCS 올리기 실패 ${res.status}`)
      }
    },
    async remove(key: string) {
      for (const size of IMAGE_SIZES) {
        const res = await f(
          `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(objectName(key, size))}`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${await token()}` },
          }
        )
        if (!res.ok && res.status !== 404)
          throw new Error(`GCS 지우기 실패 ${res.status}`)
      }
    },
    url: (key: string, size: ImageSize) =>
      `${opts.publicBase}/${objectName(key, size)}`,
  }
}

/** 비밀 키를 싣는 머리글 — 새 비밀 키(sb_secret_…)는 apikey에만: 「Send publishable and secret keys on the `apikey` header, not on
 *  `Authorization: Bearer`. Because the keys aren't JWTs, anything that tries to verify one as a JWT fails.」(supabase.com/docs/guides/api/api-keys).
 *  옛 service_role 키(JWT — eyJ…)면 Authorization에도 싣는다(「you can use the `service key` in the `Authorization` header」 — supabase.com/docs/guides/storage/security/access-control) */
export const supabaseAuth = (key: string): Record<string, string> =>
  key.startsWith("eyJ")
    ? { apikey: key, authorization: `Bearer ${key}` }
    : { apikey: key }

/** Supabase Storage(데모 — STORAGE=supabase) — REST를 fetch로. 비밀 키는 RLS를 건너뛴다(「Policies never apply to a secret key」 — api-keys 문서) — 버킷 정책이 필요 없다.
 *  올리기: POST /storage/v1/object/<버킷>/<경로> · 본문은 바이트 그대로(「curl -X POST …/storage/v1/object/{bucket_name}/{file_path}」 —
 *    supabase.com/docs/guides/storage/uploads/standard-uploads) · 같은 경로면 400이라 x-upsert: true(되돌림이 견본을 매시 다시 올린다 — 같은 문서) ·
 *    cache-control 머리글(supabase-js가 업로드 때 싣는 머리글 — 날 HTTP의 값 꼴은 문서에 없다 → 배포 때 GET 응답 머리글로 실측)
 *  지우기: DELETE /storage/v1/object/<버킷> + { prefixes: [경로…] }(github.com/supabase/storage src/http/routes/object/deleteObjects.ts) — 없는 경로도 200(지운 것만 돌려준다)
 *  공개 주소: <SUPABASE_URL>/storage/v1/object/public/<버킷>/<경로>(src/config.ts 기본값 · 공개 버킷) */
export function supabaseStore(opts: {
  url: string
  key: string
  bucket: string
  publicBase: string
  fetch?: Fetch
}) {
  const f = opts.fetch ?? fetch
  const base = `${opts.url}/storage/v1/object/${encodeURIComponent(opts.bucket)}`
  const auth = supabaseAuth(opts.key)
  return {
    async put(key: string, files: ImageFiles) {
      for (const size of IMAGE_SIZES) {
        const res = await f(`${base}/${objectName(key, size)}`, {
          method: "POST",
          headers: {
            ...auth,
            "content-type": "image/jpeg",
            "cache-control": CACHE_CONTROL,
            "x-upsert": "true",
          },
          body: Buffer.from(files[size]),
        })
        // 본문(오류 글)은 남기지 않는다 — 상태만
        if (!res.ok) throw new Error(`Supabase 올리기 실패 ${res.status}`)
      }
    },
    async remove(key: string) {
      const res = await f(base, {
        method: "DELETE",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          prefixes: IMAGE_SIZES.map((size) => objectName(key, size)),
        }),
      })
      if (!res.ok && res.status !== 404)
        throw new Error(`Supabase 지우기 실패 ${res.status}`)
    },
    url: (key: string, size: ImageSize) =>
      `${opts.publicBase}/${objectName(key, size)}`,
  }
}

/** 시험용 — 메모리에 두고, 다음 put · remove를 실패시킬 수 있다 */
export function memoryStore(publicBase = "http://img.test") {
  const files = new Map<string, Uint8Array>()
  const fail = { put: false, remove: false }
  return {
    files,
    fail,
    async put(key: string, f: ImageFiles) {
      if (fail.put) throw new Error("저장소 쓰기 실패(시험)")
      for (const size of IMAGE_SIZES) files.set(objectName(key, size), f[size])
    },
    async remove(key: string) {
      if (fail.remove) throw new Error("저장소 지우기 실패(시험)")
      for (const size of IMAGE_SIZES) files.delete(objectName(key, size))
    },
    url: (key: string, size: ImageSize) =>
      `${publicBase}/${objectName(key, size)}`,
  }
}

export type FsStore = ReturnType<typeof fsStore>

let current: ImageStore | null = null
let local: FsStore | null = null

/** 설정대로 만든 저장소 — 프로세스에 하나(처음 부를 때 만든다 — 시험이 설정을 바꾼 뒤 부르게) */
export function getStore(): ImageStore {
  if (current) return current
  const c = loadConfig()
  if (c.storage === "gcs") {
    current = gcsStore({
      bucket: c.imageBucket as string,
      publicBase: c.imagePublicBase,
    })
  } else if (c.storage === "supabase") {
    current = supabaseStore({
      url: c.supabaseUrl as string,
      key: c.supabaseSecretKey as string,
      bucket: c.imageBucket as string,
      publicBase: c.imagePublicBase,
    })
  } else {
    local = fsStore(c.storageDir, c.imagePublicBase)
    current = local
  }
  return current
}

/** fs 저장소일 때만 — /media가 파일을 읽는다 */
export function getLocalStore(): FsStore | null {
  getStore()
  return local
}

/** 시험이 저장소를 바꿔 끼운다(실패 주입) — null이면 설정대로 다시 */
export function setStore(store: ImageStore | null) {
  current = store
  if (store === null) local = null
}
