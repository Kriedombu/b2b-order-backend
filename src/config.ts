// 설정 — 환경 변수에서 읽는다. .env는 Node의 --env-file-if-exists가 읽는다(package.json scripts)
// 값이 없거나 틀리면 시작할 때 멈춘다 — 잘못된 설정으로 돌다가 요청 중에 터지지 않게
import { fileURLToPath } from "node:url"

export type Config = {
  /** 듣는 주소 — 로컬은 127.0.0.1, 컨테이너 · 배포는 0.0.0.0 */
  host: string
  /** 배포 형태인가 — HOST=0.0.0.0 · ::(컨테이너 · GCP) 또는 VERCEL=1(Vercel 함수 — 듣지 않아 HOST가 없다) 또는 DEPLOY=1(명시 표시). 켜지면 배포 가드(아래 필수 값)가 돈다 */
  deploy: boolean
  /** 듣는 포트 — 0이면 OS가 빈 포트를 고른다 */
  port: number
  databaseUrl: string
  /** DB 연결 시간 제한(초) — 닿지 않는 DB면 이만큼만 기다리고 실패한다(postgres.js 기본은 30초) */
  dbConnectTimeout: number
  /** 프로세스당 DB 연결 상한(DB_POOL_MAX · 기본 10 — postgres.js 기본과 같다). 작은 인스턴스는 줄인다(db-f1-micro — deploy/50-backend.sh) */
  dbPoolMax: number
  /** 이름 있는 준비 문장(prepared statement)을 쓰는가(DB_PREPARE · 기본 1 — postgres.js 기본). 트랜잭션 풀러(Supabase 6543 · PgBouncer 트랜잭션 모드)면 0
   *  — 「Prepared statements aren't supported by the shared pooler, so turn them off」(supabase.com/docs/guides/database/connecting-to-postgres) */
  dbPrepare: boolean
  /** 공유 비밀 하나 — 있으면 백엔드는 이 값을 머리글(src/app.ts INTERNAL_HEADER)로 가져온 요청만 받는다. 프론트 서버만 이 값을 안다(직접 주소 막기).
   *  로컬 · 검토(두 프론트 with-backend)용 — 모든 표면이 같은 값. 배포 형태에서는 쓰지 않는다(표면마다 따로 — 아래 둘). 로컬 · 게이트는 비워 둔다(null) */
  internalSecret: string | null
  /** 표면별 공유 비밀(W7 D4 나 · H-8) — web은 사용자 웹 서버가 `/api/admin/*` 밖에만, admin은 어드민 서버가 `/api/admin/*`에만 싣는다.
   *  둘 다 있거나 둘 다 없다 · 서로 다르다 · INTERNAL_SECRET과 함께 쓰지 않는다. 배포 형태에서는 필수 */
  internalSecretWeb: string | null
  internalSecretAdmin: string | null
  /** 오류 추적(Sentry) 주소 — 없으면 끔(src/sentry.ts) */
  sentryDsn: string | null
  /** Sentry에 붙는 환경 이름(local · staging · production 등) */
  sentryEnvironment: string
  /** 검토 모드 — 시험 약속(계약 x-test-only: 리셋 · 시험 로그인 · 시계 · 담당자 동작)을 연다. 꺼져 있으면 그 주소는 없는 주소처럼 404(계약 머리 설명).
   *  REVIEW_MODE=1일 때만 켜진다 — 사용자 웹의 검토 빌드(NEXT_PUBLIC_REVIEW=1)와 짝 */
  reviewMode: boolean
  /** 데모 모드(DEMO_MODE=1 · 계약 1.14.0) — 체험 계정(src/demo.ts)의 막힌 동작은 403 DEMO_LOCKED · 메일은 밖으로 보내지 않음 · 정각 되돌림 경로(/jobs/demo-reset)를 연다.
   *  검토 모드와 함께 켜지 않는다 · 비밀번호 DEMO_PASSWORD · 작업 비밀 JOB_SECRET 필수. 없으면 지금과 똑같다 */
  demoMode: boolean
  /** 체험 계정 비밀번호(DEMO_PASSWORD — 로그인 화면에 보이는 공개 값이지만 코드에 박지 않는다 · 8자 이상 글자+숫자). 데모 모드가 아니면 null */
  demoPassword: string | null
  /** 입금 기한 작업을 이 프로세스가 5분마다 돌리는가(src/shop/jobs.ts) — 기본 켬. 배포처 예약 작업으로 옮기면(W7) EXPIRE_JOB=0. 검토 모드에서는 이 값과 상관없이 돌지 않는다 */
  expireJob: boolean
  /** 토스페이먼츠 시크릿 키(src/pg.ts) — 없으면 null(카드 승인 · PG 취소 불가). 비밀 — 오류 글에 넣지 않는다 */
  tossSecretKey: string | null
  /** 토스 API 주소 — 시험이 가짜 서버로 바꾼다 */
  tossApiBase: string
  /** 상품 이미지 저장소(src/storage.ts) — fs(로컬 · 검토 · 게이트 — 백엔드 /media가 내준다) · gcs(GCP 배포) · supabase(데모 — Supabase Storage). 배포 형태에서 fs면 시작에서 멈춘다(컨테이너 디스크는 인스턴스와 함께 사라진다) */
  storage: "fs" | "gcs" | "supabase"
  /** fs 저장소 폴더 — 기본은 이 레포의 .storage(커밋하지 않음) */
  storageDir: string
  /** 버킷 이름 — gcs · supabase면 필수 */
  imageBucket: string | null
  /** Supabase 프로젝트 주소(https://<ref>.supabase.co — 경로 없이) — STORAGE=supabase면 필수 */
  supabaseUrl: string | null
  /** Supabase 비밀 키(sb_secret_… — 서버 전용 · RLS를 건너뛴다) — STORAGE=supabase면 필수. 비밀 — 오류 글에 넣지 않는다 */
  supabaseSecretKey: string | null
  /** 브라우저가 받는 이미지 주소의 앞부분(끝 / 없이) — fs 기본 http://<HOST>:<PORT>/media · gcs 기본 https://storage.googleapis.com/<버킷> */
  imagePublicBase: string
  /** 이미지 정리 작업(삭제 큐 — src/images.ts)을 이 프로세스가 5분마다 돌리는가 — 기본 켬. 배포처 예약 작업으로 옮기면 0(W7). 검토 모드에서는 시험 약속으로만 */
  imageSweep: boolean
  /** 예약 작업 비밀(W7) — 배포처 예약 작업(Cloud Scheduler)이 /jobs/*(src/app.ts)를 부를 때 머리글 x-internal-secret에 싣는다. 표면 비밀과 다르다.
   *  있으면 이 프로세스가 돌리지 않는 작업(EXPIRE_JOB=0 · IMAGE_SWEEP=0)의 주소만 열린다. 검토 모드에서는 쓰지 않는다(작업은 시험 약속으로만 — B-33) */
  jobSecret: string | null
  /** 사용자 웹 · 어드민의 공개 주소(https://호스트 — 끝 / 없이) — 메일 속 링크를 절대 주소로(src/shop/mail.ts mailLink). 없으면 상대 주소(로컬 · 검토 — 판정 표가 본문에서 링크를 읽는다).
   *  배포 형태에서는 필수 · https만(받은편지함의 링크가 눌려야 한다 — B-73) */
  webOrigin: string | null
  adminOrigin: string | null
  /** 메일 발송(W7 D3 마 — src/shop/mail.ts) — Apps Script 웹 앱 주소(https …/exec)와 그 스크립트 속성 MAIL_SECRET과 같은 값. 둘 다 있거나 둘 다 없다 · 없으면 쌓기만(로컬).
   *  배포 형태에서는 필수 · 검토 모드에서는 쓰지 않는다(판정 표가 본문의 토큰을 읽고 · 견본 주소로 보내지 않게) */
  mailUrl: string | null
  mailSecret: string | null
}

/** 공유 비밀의 최소 길이 — 무작위 32자 이상(예: openssl rand -base64 32) */
export const INTERNAL_SECRET_MIN = 32

/** 배포 형태 — 컨테이너 · 배포처는 모든 네트워크(IPv4 0.0.0.0 · IPv6 ::)로 듣는다 */
export const isDeployHost = (host: string) =>
  host === "0.0.0.0" || host === "::"

/** 배포 형태의 표시 — 오류 글에 쓰는 이름(없으면 null = 로컬 · 검토 · 게이트).
 *  HOST(GCP · 컨테이너) · VERCEL=1(Vercel이 빌드 · 실행 때 주는 시스템 변수 — 「VERCEL … Available at: Both build and runtime」
 *  vercel.com/docs/environment-variables/system-environment-variables) · DEPLOY=1(명시 — 다른 서버리스) */
export function deployMark(
  env: NodeJS.ProcessEnv,
  host: string
): string | null {
  if (isDeployHost(host)) return `HOST=${host}`
  if (value(env.VERCEL) === "1") return "VERCEL=1"
  if (value(env.DEPLOY) === "1") return "DEPLOY=1"
  return null
}

/** 체험 계정 비밀번호 규칙 — 어드민 비밀번호 규칙(src/admin/platform.ts PASSWORD_MIN · 글자와 숫자)과 같다 */
const DEMO_PASSWORD_MIN = 8

/** fs 이미지 저장소 기본 폴더 — 이 레포의 .storage(.gitignore) */
export const STORAGE_DIR_DEFAULT = fileURLToPath(
  new URL("../.storage", import.meta.url)
)

/** 빈 글은 없는 것으로 — `.env`의 `PORT=`가 0(무작위 포트)이 되지 않게 */
const value = (v: string | undefined) =>
  v === undefined || v.trim() === "" ? undefined : v.trim()

/** 비밀 하나 — 비면 null · 짧으면 멈춘다. 값은 오류 글에 넣지 않는다 */
function secretOf(env: NodeJS.ProcessEnv, name: string): string | null {
  const v = value(env[name]) ?? null
  if (v !== null && v.length < INTERNAL_SECRET_MIN)
    throw new Error(
      `${name}이 너무 짧다 — ${INTERNAL_SECRET_MIN}자 이상 무작위 값을 넣는다`
    )
  return v
}

/** 공개 주소 하나(https://호스트[:포트] — 경로 없이) — 끝 /는 지운다. 배포 형태에서는 필수 · https만 */
function originOf(
  env: NodeJS.ProcessEnv,
  name: string,
  deploy: string | null
): string | null {
  const v = value(env[name])?.replace(/\/+$/, "") ?? null
  if (v === null) {
    if (deploy !== null)
      throw new Error(
        `배포(${deploy})에서 ${name}이 없다 — 메일 속 링크가 상대 주소로 나가 받은편지함에서 눌리지 않는다(https://…run.app 등 공개 주소를 넣는다)`
      )
    return null
  }
  let url: URL
  try {
    url = new URL(v)
  } catch {
    throw new Error(`${name}이 주소가 아니다(https://호스트): ${v}`)
  }
  if (url.origin !== v)
    throw new Error(`${name}은 경로 없는 주소다(https://호스트): ${v}`)
  if (deploy !== null && url.protocol !== "https:")
    throw new Error(`배포(${deploy})에서 ${name}이 https가 아니다: ${v}`)
  return v
}

/** 로컬 개발 DB의 계정(compose.yaml · .env.example) — 저장소에 적힌 값이라 배포에 쓰지 않는다 */
const LOCAL_DB_ACCOUNT = { username: "app", password: "app" }

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL
  if (!databaseUrl)
    throw new Error("DATABASE_URL이 없다 — .env.example을 .env로 복사한다")
  const host = value(env.HOST) ?? "127.0.0.1"
  const port = Number(value(env.PORT) ?? 8080)
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`PORT가 올바르지 않다: ${env.PORT}`)
  const dbConnectTimeout = Number(value(env.DB_CONNECT_TIMEOUT) ?? 5)
  if (
    !Number.isInteger(dbConnectTimeout) ||
    dbConnectTimeout < 1 ||
    dbConnectTimeout > 60
  )
    throw new Error(
      `DB_CONNECT_TIMEOUT이 올바르지 않다(1~60초 정수): ${env.DB_CONNECT_TIMEOUT}`
    )
  const dbPoolMax = Number(value(env.DB_POOL_MAX) ?? 10)
  if (!Number.isInteger(dbPoolMax) || dbPoolMax < 1 || dbPoolMax > 100)
    throw new Error(
      `DB_POOL_MAX가 올바르지 않다(1~100 정수): ${env.DB_POOL_MAX}`
    )
  const prepare = value(env.DB_PREPARE) ?? "1"
  if (prepare !== "0" && prepare !== "1")
    throw new Error(`DB_PREPARE는 0 또는 1이다: ${env.DB_PREPARE}`)
  const deploy = deployMark(env, host)
  const internalSecret = secretOf(env, "INTERNAL_SECRET")
  const internalSecretWeb = secretOf(env, "INTERNAL_SECRET_WEB")
  const internalSecretAdmin = secretOf(env, "INTERNAL_SECRET_ADMIN")
  if ((internalSecretWeb === null) !== (internalSecretAdmin === null))
    throw new Error(
      "INTERNAL_SECRET_WEB · INTERNAL_SECRET_ADMIN은 둘 다 넣는다 — 하나만 있으면 다른 표면이 하나짜리 비밀로 남는다"
    )
  if (internalSecretWeb !== null) {
    if (internalSecret !== null)
      throw new Error(
        "INTERNAL_SECRET과 표면별 비밀(INTERNAL_SECRET_WEB · INTERNAL_SECRET_ADMIN)을 함께 넣었다 — 어느 하나만 쓴다"
      )
    if (internalSecretWeb === internalSecretAdmin)
      throw new Error(
        "INTERNAL_SECRET_WEB과 INTERNAL_SECRET_ADMIN이 같다 — 표면마다 다른 무작위 값을 넣는다"
      )
  }
  if (deploy !== null) {
    // 배포 형태(컨테이너 · 배포처는 0.0.0.0으로 듣는다 — .env.example)에서는 배포에 필요한 값이 있어야 한다 — 없으면 시작에서 멈춘다.
    // 필수 값은 「로컬 개발 DB가 아닌 DATABASE_URL」과 공유 비밀(INTERNAL_SECRET), 그리고 배포에 필요한 값(공개 주소 등 — 아래).
    // 오류 글에는 DATABASE_URL 값을 넣지 않는다(비밀번호가 실린다)
    let url: URL
    try {
      url = new URL(databaseUrl)
    } catch {
      throw new Error("DATABASE_URL이 주소가 아니다(postgres://…)")
    }
    if (
      url.username === LOCAL_DB_ACCOUNT.username &&
      url.password === LOCAL_DB_ACCOUNT.password
    )
      throw new Error(
        `배포(${deploy})에서 DATABASE_URL이 로컬 개발 DB 계정(compose.yaml)이다 — 배포처 DB 주소를 넣는다`
      )
    // 배포에서는 백엔드 주소로 바로 오는 호출을 막는다 — 프론트 서버만 공유 비밀을 붙인다.
    // 비밀은 표면마다 따로 — 사용자 웹 서버가 새도 그 값으로 /api/admin/*을 부르지 못한다(W7 D4 나 · H-8)
    if (internalSecret !== null)
      throw new Error(
        `배포(${deploy})에서 INTERNAL_SECRET 하나 — 표면마다 따로 INTERNAL_SECRET_WEB · INTERNAL_SECRET_ADMIN을 넣는다(사용자 웹 서버의 값으로 어드민 연산을 부르지 못하게)`
      )
    if (internalSecretWeb === null)
      throw new Error(
        `배포(${deploy})에서 INTERNAL_SECRET_WEB · INTERNAL_SECRET_ADMIN이 없다 — 표면마다 다른 ${INTERNAL_SECRET_MIN}자 이상 무작위 값을 넣는다(백엔드 주소로 바로 오는 호출을 막는다)`
      )
    // 배포에서는 시험 약속(리셋 = DB 비우기 · 비밀번호 없는 시험 로그인)과 견본 비밀번호를 열지 않는다 — 프론트 일반 빌드도 /api/review/*를 넘긴다(W6 실측)
    if (value(env.REVIEW_MODE) === "1")
      throw new Error(
        `배포(${deploy})에서 REVIEW_MODE=1 — 시험 약속(리셋 · 시험 로그인)이 열린다. 배포에서는 끈다(검토는 HOST=127.0.0.1)`
      )
  }
  const sentryDsn = value(env.SENTRY_DSN) ?? null
  if (sentryDsn !== null) {
    try {
      new URL(sentryDsn)
    } catch {
      throw new Error("SENTRY_DSN이 주소가 아니다(https://…@…/프로젝트 번호)")
    }
  }
  const sentryEnvironment = value(env.SENTRY_ENVIRONMENT) ?? "local"
  const review = value(env.REVIEW_MODE) ?? "0"
  if (review !== "0" && review !== "1")
    throw new Error(`REVIEW_MODE는 0 또는 1이다: ${env.REVIEW_MODE}`)
  const job = value(env.EXPIRE_JOB) ?? "1"
  if (job !== "0" && job !== "1")
    throw new Error(`EXPIRE_JOB은 0 또는 1이다: ${env.EXPIRE_JOB}`)
  const sweep = value(env.IMAGE_SWEEP) ?? "1"
  if (sweep !== "0" && sweep !== "1")
    throw new Error(`IMAGE_SWEEP은 0 또는 1이다: ${env.IMAGE_SWEEP}`)
  const demo = value(env.DEMO_MODE) ?? "0"
  if (demo !== "0" && demo !== "1")
    throw new Error(`DEMO_MODE는 0 또는 1이다: ${env.DEMO_MODE}`)
  // 데모(공개 체험)에서 검토 모드를 같이 켜면 비밀번호 없는 시험 로그인 · 시계 · 담당자 동작이 공개 주소에 열린다
  if (demo === "1" && review === "1")
    throw new Error(
      "DEMO_MODE=1과 REVIEW_MODE=1을 함께 켰다 — 검토 모드는 시험 로그인(비밀번호 없음)을 연다. 데모는 REVIEW_MODE를 끈다"
    )
  let demoPassword: string | null = null
  if (demo === "1") {
    demoPassword = value(env.DEMO_PASSWORD) ?? null
    if (
      demoPassword === null ||
      demoPassword.length < DEMO_PASSWORD_MIN ||
      !/[A-Za-z가-힣]/.test(demoPassword) ||
      !/\d/.test(demoPassword)
    )
      throw new Error(
        `DEMO_MODE=1인데 DEMO_PASSWORD가 없거나 약하다 — 체험 계정 비밀번호를 ${DEMO_PASSWORD_MIN}자 이상, 글자와 숫자를 함께 넣는다`
      )
  }
  const jobSecret = secretOf(env, "JOB_SECRET")
  // 데모의 정각 되돌림은 예약 작업(Cloudflare Cron)이 /jobs/demo-reset을 부른다 — 부를 길이 없으면 데모가 되돌아가지 않는다
  if (demo === "1" && jobSecret === null)
    throw new Error(
      "DEMO_MODE=1인데 JOB_SECRET이 없다 — 정각 되돌림(/jobs/demo-reset)을 부를 수 없다"
    )
  if (jobSecret !== null) {
    if (review === "1")
      throw new Error(
        "REVIEW_MODE=1에서 JOB_SECRET — 검토 모드의 작업은 시험 약속으로만 돈다(예약 작업 주소를 열지 않는다)"
      )
    if (
      [internalSecret, internalSecretWeb, internalSecretAdmin].includes(
        jobSecret
      )
    )
      throw new Error(
        "JOB_SECRET이 표면 비밀(INTERNAL_SECRET*)과 같다 — 다른 무작위 값을 넣는다"
      )
    if (job === "1" && sweep === "1" && demo !== "1")
      throw new Error(
        "JOB_SECRET이 있는데 EXPIRE_JOB · IMAGE_SWEEP이 둘 다 켜져 있다 — 예약 작업이 부를 작업이 없다(예약 작업으로 옮긴 작업을 0으로)"
      )
  }
  // Vercel 함수에는 프로세스 타이머가 없다(진입 api/index.ts는 서버 · 타이머를 띄우지 않는다) — 켜 두면 그 작업은 아무도 돌리지 않는다
  if (value(env.VERCEL) === "1" && (job === "1" || sweep === "1"))
    throw new Error(
      "VERCEL=1에서 EXPIRE_JOB · IMAGE_SWEEP이 켜져 있다 — 함수에는 5분 타이머가 없다. 둘 다 0으로 두고 예약 작업이 /jobs/*를 부르게 한다"
    )
  // 배포에서 이 프로세스가 작업을 끄면 예약 작업이 불러야 한다 — 부를 길(JOB_SECRET)이 없으면 그 작업은 아무도 돌리지 않는다
  if (deploy !== null && (job === "0" || sweep === "0") && jobSecret === null)
    throw new Error(
      `배포(${deploy})에서 EXPIRE_JOB=0 또는 IMAGE_SWEEP=0인데 JOB_SECRET이 없다 — 예약 작업이 /jobs/*를 부를 수 없어 그 작업이 돌지 않는다`
    )
  const mailUrl = value(env.MAIL_URL) ?? null
  const mailSecret = secretOf(env, "MAIL_SECRET")
  if ((mailUrl === null) !== (mailSecret === null))
    throw new Error(
      "MAIL_URL · MAIL_SECRET은 둘 다 넣는다(Apps Script 웹 앱 주소와 그 스크립트 속성 MAIL_SECRET 값)"
    )
  if (mailUrl !== null) {
    let u: URL
    try {
      u = new URL(mailUrl)
    } catch {
      throw new Error(
        "MAIL_URL이 주소가 아니다(https://script.google.com/…/exec)"
      )
    }
    // 본문에 공유 비밀이 실린다
    if (u.protocol !== "https:")
      throw new Error("MAIL_URL이 https가 아니다 — 본문에 공유 비밀이 실린다")
    if (review === "1")
      throw new Error(
        "REVIEW_MODE=1에서 MAIL_URL — 검토 모드는 메일을 보내지 않는다(판정 표가 본문의 토큰을 읽는다 · 견본 주소)"
      )
    if (
      [
        internalSecret,
        internalSecretWeb,
        internalSecretAdmin,
        jobSecret,
      ].includes(mailSecret)
    )
      throw new Error(
        "MAIL_SECRET이 다른 공유 비밀과 같다 — 다른 무작위 값을 넣는다"
      )
  }
  // 데모는 메일을 밖으로 보내지 않는다(src/shop/mail.ts) — 발송 수단이 없어도 된다
  if (deploy !== null && mailUrl === null && demo !== "1")
    throw new Error(
      `배포(${deploy})에서 MAIL_URL · MAIL_SECRET이 없다 — 초대 · 비밀번호 재설정 · 주문 메일이 쌓이기만 한다(deploy/apps-script)`
    )
  const webOrigin = originOf(env, "WEB_ORIGIN", deploy)
  const adminOrigin = originOf(env, "ADMIN_ORIGIN", deploy)
  const storage = value(env.STORAGE) ?? "fs"
  if (storage !== "fs" && storage !== "gcs" && storage !== "supabase")
    throw new Error(`STORAGE는 fs · gcs · supabase 중 하나다: ${env.STORAGE}`)
  const imageBucket = value(env.IMAGE_BUCKET) ?? null
  if (storage !== "fs" && imageBucket === null)
    throw new Error(`STORAGE=${storage}인데 IMAGE_BUCKET이 없다`)
  let supabaseUrl: string | null = null
  let supabaseSecretKey: string | null = null
  if (storage === "supabase") {
    supabaseUrl = value(env.SUPABASE_URL)?.replace(/\/+$/, "") ?? null
    supabaseSecretKey = value(env.SUPABASE_SECRET_KEY) ?? null
    if (supabaseUrl === null || supabaseSecretKey === null)
      throw new Error(
        "STORAGE=supabase인데 SUPABASE_URL · SUPABASE_SECRET_KEY가 없다(https://<ref>.supabase.co · 비밀 키 sb_secret_…)"
      )
    let u: URL
    try {
      u = new URL(supabaseUrl)
    } catch {
      throw new Error("SUPABASE_URL이 주소가 아니다(https://<ref>.supabase.co)")
    }
    // 머리글에 비밀 키가 실린다
    if (u.protocol !== "https:" && deploy !== null)
      throw new Error(`배포(${deploy})에서 SUPABASE_URL이 https가 아니다`)
    if (u.origin !== supabaseUrl)
      throw new Error(
        "SUPABASE_URL은 경로 없는 주소다(https://<ref>.supabase.co)"
      )
  }
  // 배포 형태의 디스크는 인스턴스와 함께 사라진다 — 이미지는 버킷에(설계안 §2-4)
  if (deploy !== null && storage === "fs")
    throw new Error(
      `배포(${deploy})에서 STORAGE=fs — 이미지가 인스턴스와 함께 사라진다. STORAGE=gcs와 IMAGE_BUCKET을 넣는다`
    )
  // 시험 약속 리셋은 이미지 줄을 큐 없이 지운다 — 검토 모드는 로컬 저장소만(설계안 반박 R10). 데모 되돌림은 견본이 아닌 파일을 지운다(src/demo.ts)
  if (review === "1" && storage !== "fs")
    throw new Error(
      `REVIEW_MODE=1에서 STORAGE=${storage} — 리셋이 버킷에 고아 파일을 남긴다. 검토 모드는 STORAGE=fs`
    )
  const publicBase =
    value(env.IMAGE_PUBLIC_BASE) ??
    (storage === "gcs"
      ? `https://storage.googleapis.com/${imageBucket}`
      : storage === "supabase"
        ? // 공개 버킷 주소 — 「https://[project_id].supabase.co/storage/v1/object/public/[bucket]/[asset-name]」(supabase.com/docs/guides/storage/serving/downloads)
          `${supabaseUrl}/storage/v1/object/public/${imageBucket}`
        : `http://${host.includes(":") ? `[${host}]` : host}:${port}/media`)
  let publicUrl: URL
  try {
    publicUrl = new URL(publicBase)
  } catch {
    throw new Error("IMAGE_PUBLIC_BASE가 주소가 아니다(https://…)")
  }
  // 배포 웹은 https — http 사진은 혼합 콘텐츠로 막혀 자리표시만 보인다(이미지 새 검토 IR-08)
  if (deploy !== null && publicUrl.protocol !== "https:")
    throw new Error(
      `배포(${deploy})에서 IMAGE_PUBLIC_BASE가 https가 아니다: ${publicBase}`
    )
  return {
    host,
    deploy: deploy !== null,
    port,
    databaseUrl,
    dbConnectTimeout,
    dbPoolMax,
    dbPrepare: prepare === "1",
    internalSecret,
    internalSecretWeb,
    internalSecretAdmin,
    sentryDsn,
    sentryEnvironment,
    reviewMode: review === "1",
    demoMode: demo === "1",
    demoPassword,
    expireJob: job === "1",
    tossSecretKey: value(env.TOSS_SECRET_KEY) ?? null,
    tossApiBase: (
      value(env.TOSS_API_BASE) ?? "https://api.tosspayments.com"
    ).replace(/\/+$/, ""),
    storage,
    storageDir: value(env.STORAGE_DIR) ?? STORAGE_DIR_DEFAULT,
    imageBucket,
    supabaseUrl,
    supabaseSecretKey,
    imagePublicBase: publicBase.replace(/\/+$/, ""),
    imageSweep: sweep === "1",
    jobSecret,
    webOrigin,
    adminOrigin,
    mailUrl,
    mailSecret,
  }
}
