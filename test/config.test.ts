import assert from "node:assert/strict"
import { test } from "node:test"

import { loadConfig, STORAGE_DIR_DEFAULT } from "../src/config.ts"

/** 배포 형태는 이미지 저장소가 버킷이어야 뜬다(STORAGE=fs면 멈춤) */
const GCS = { STORAGE: "gcs", IMAGE_BUCKET: "b-test" }
/** 배포 형태에 필요한 값 — 표면마다 따로인 공유 비밀(W7 D4 나) · 두 프론트 공개 주소(메일 링크) */
const DEPLOY = {
  INTERNAL_SECRET_WEB: "w".repeat(32),
  INTERNAL_SECRET_ADMIN: "a".repeat(32),
  WEB_ORIGIN: "https://web.example",
  ADMIN_ORIGIN: "https://admin.example",
  MAIL_URL: "https://script.example/exec",
  MAIL_SECRET: "m".repeat(32),
}

test("DATABASE_URL이 없으면 시작할 때 멈춘다", () => {
  assert.throws(() => loadConfig({}), /DATABASE_URL/)
})

test("PORT가 0~65535 정수가 아니면 멈춘다", () => {
  for (const PORT of ["abc", "-1", "65536", "1.5"])
    assert.throws(() => loadConfig({ DATABASE_URL: "x", PORT }), /PORT/)
})

test("배포 형태(HOST=0.0.0.0)에서 DATABASE_URL이 로컬 개발 DB 계정이거나 주소가 아니면 멈춘다 — 127.0.0.1은 괜찮다", () => {
  const local = "postgres://app:app@127.0.0.1:54320/app"
  const deploy = (DATABASE_URL: string) =>
    loadConfig({
      DATABASE_URL,
      HOST: "0.0.0.0",
      ...DEPLOY,
      ...GCS,
    })
  assert.throws(() => deploy(local), /DATABASE_URL이 로컬 개발 DB 계정/)
  // 레포마다 로컬 DB 포트가 다를 수 있다 — 포트가 아니라 계정으로 본다
  assert.throws(
    () => deploy("postgres://app:app@127.0.0.1:54399/app"),
    /DATABASE_URL이 로컬 개발 DB 계정/
  )
  assert.throws(() => deploy("x"), /DATABASE_URL이 주소가 아니다/)
  // 로컬 · 게이트는 로컬 개발 DB로 돈다
  assert.equal(loadConfig({ DATABASE_URL: local }).host, "127.0.0.1")
  // 배포처 DB면 뜬다
  assert.equal(
    deploy("postgres://svc:s3cret@db.internal:5432/app").host,
    "0.0.0.0"
  )
})

test("기본값 — 127.0.0.1:8080 · DB 연결 시간 제한 5초", () => {
  assert.deepEqual(loadConfig({ DATABASE_URL: "x" }), {
    host: "127.0.0.1",
    deploy: false,
    port: 8080,
    databaseUrl: "x",
    dbConnectTimeout: 5,
    dbPoolMax: 10,
    dbPrepare: true,
    internalSecret: null,
    internalSecretWeb: null,
    internalSecretAdmin: null,
    sentryDsn: null,
    sentryEnvironment: "local",
    reviewMode: false,
    demoMode: false,
    demoPassword: null,
    expireJob: true,
    tossSecretKey: null,
    tossApiBase: "https://api.tosspayments.com",
    storage: "fs",
    storageDir: STORAGE_DIR_DEFAULT,
    imageBucket: null,
    supabaseUrl: null,
    supabaseSecretKey: null,
    imagePublicBase: "http://127.0.0.1:8080/media",
    imageSweep: true,
    jobSecret: null,
    webOrigin: null,
    adminOrigin: null,
    mailUrl: null,
    mailSecret: null,
  })
})

test("SENTRY_DSN — 비면 끔(null) · 주소가 아니면 멈춘다", () => {
  assert.equal(
    loadConfig({ DATABASE_URL: "x", SENTRY_DSN: " " }).sentryDsn,
    null
  )
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", SENTRY_DSN: "nope" }),
    /SENTRY_DSN/
  )
  const c = loadConfig({
    DATABASE_URL: "x",
    SENTRY_DSN: "https://k@o1.ingest.example/2",
    SENTRY_ENVIRONMENT: "staging",
  })
  assert.equal(c.sentryEnvironment, "staging")
})

test("공유 비밀 — 배포 형태에서 없으면 멈춘다 · 짧으면 어디서든 멈춘다 · 값은 오류 글에 없다", () => {
  const db = "postgres://svc:s3cret@db.internal:5432/app"
  for (const HOST of ["0.0.0.0", "::"])
    assert.throws(
      () => loadConfig({ DATABASE_URL: db, HOST }),
      /INTERNAL_SECRET_WEB · INTERNAL_SECRET_ADMIN이 없다/
    )
  for (const name of [
    "INTERNAL_SECRET",
    "INTERNAL_SECRET_WEB",
    "INTERNAL_SECRET_ADMIN",
  ])
    assert.throws(
      () =>
        loadConfig({ DATABASE_URL: "x", ...DEPLOY, [name]: "short-secret" }),
      (e: Error) =>
        e.message.startsWith(`${name}이 너무 짧다`) &&
        !e.message.includes("short-secret")
    )
  const ok = loadConfig({
    DATABASE_URL: db,
    HOST: "0.0.0.0",
    ...DEPLOY,
    ...GCS,
  })
  assert.equal(ok.internalSecretWeb, DEPLOY.INTERNAL_SECRET_WEB)
  assert.equal(ok.internalSecretAdmin, DEPLOY.INTERNAL_SECRET_ADMIN)
  assert.equal(ok.internalSecret, null)
})

test("표면별 비밀(D4 나) — 배포 형태에서 하나짜리면 멈춘다 · 둘 중 하나만 · 같은 값 · 하나짜리와 함께면 어디서든 멈춘다 · 로컬은 하나짜리로 돈다", () => {
  const db = "postgres://svc:s3cret@db.internal:5432/app"
  const one = "k".repeat(40)
  for (const HOST of ["0.0.0.0", "::"])
    assert.throws(
      () =>
        loadConfig({ DATABASE_URL: db, HOST, INTERNAL_SECRET: one, ...GCS }),
      (e: Error) =>
        /INTERNAL_SECRET 하나/.test(e.message) && !e.message.includes(one)
    )
  for (const half of [
    { INTERNAL_SECRET_WEB: DEPLOY.INTERNAL_SECRET_WEB },
    { INTERNAL_SECRET_ADMIN: DEPLOY.INTERNAL_SECRET_ADMIN },
  ])
    assert.throws(
      () => loadConfig({ DATABASE_URL: "x", ...half }),
      /둘 다 넣는다/
    )
  assert.throws(
    () =>
      loadConfig({
        DATABASE_URL: "x",
        INTERNAL_SECRET_WEB: one,
        INTERNAL_SECRET_ADMIN: one,
      }),
    (e: Error) => /같다/.test(e.message) && !e.message.includes(one)
  )
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", INTERNAL_SECRET: one, ...DEPLOY }),
    /함께 넣었다/
  )
  // 로컬 · 검토(두 프론트 with-backend)는 하나짜리 그대로
  const local = loadConfig({ DATABASE_URL: "x", INTERNAL_SECRET: one })
  assert.equal(local.internalSecret, one)
  assert.equal(local.internalSecretWeb, null)
})

test("빈 PORT= · HOST= 는 기본값(빈 글을 0 · 빈 주소로 읽지 않는다)", () => {
  const c = loadConfig({ DATABASE_URL: "x", PORT: "", HOST: " " })
  assert.equal(c.port, 8080)
  assert.equal(c.host, "127.0.0.1")
})

test("배포 형태 가드는 IPv6 전체(::)도 본다", () => {
  assert.throws(
    () =>
      loadConfig({
        DATABASE_URL: "postgres://app:app@127.0.0.1:54320/app",
        HOST: "::",
        ...DEPLOY,
      }),
    /DATABASE_URL이 로컬 개발 DB 계정/
  )
})

test("DB_POOL_MAX — 1~100 정수, 아니면 멈춘다", () => {
  assert.equal(loadConfig({ DATABASE_URL: "x", DB_POOL_MAX: "4" }).dbPoolMax, 4)
  for (const bad of ["0", "abc", "101", "1.5"])
    assert.throws(
      () => loadConfig({ DATABASE_URL: "x", DB_POOL_MAX: bad }),
      /DB_POOL_MAX/
    )
})

test("DB_CONNECT_TIMEOUT — 1~60초 정수, 아니면 멈춘다", () => {
  assert.equal(
    loadConfig({ DATABASE_URL: "x", DB_CONNECT_TIMEOUT: "2" }).dbConnectTimeout,
    2
  )
  for (const DB_CONNECT_TIMEOUT of ["0", "61", "1.5", "abc"])
    assert.throws(
      () => loadConfig({ DATABASE_URL: "x", DB_CONNECT_TIMEOUT }),
      /DB_CONNECT_TIMEOUT/
    )
})

test("배포 형태(0.0.0.0 · ::)에서 REVIEW_MODE=1이면 멈춘다 · 127.0.0.1은 검토 모드를 켤 수 있다(W6 · B-52)", () => {
  const deploy = {
    DATABASE_URL: "postgres://prod:pw@db.example.com:5432/app",
    ...DEPLOY,
    REVIEW_MODE: "1",
    ...GCS,
  }
  for (const HOST of ["0.0.0.0", "::"])
    assert.throws(() => loadConfig({ ...deploy, HOST }), /REVIEW_MODE=1/)
  assert.equal(
    loadConfig({ ...deploy, HOST: "0.0.0.0", REVIEW_MODE: "0" }).reviewMode,
    false
  )
  assert.equal(
    loadConfig({
      ...deploy,
      HOST: "127.0.0.1",
      STORAGE: "fs",
      MAIL_URL: "",
      MAIL_SECRET: "",
    }).reviewMode,
    true
  )
})

test("이미지 저장소 — 기본 fs · 배포 형태에서 fs면 멈춘다 · gcs는 버킷이 있어야 · 검토 모드는 fs만 · 주소 기본값 · 배포 형태 주소는 https만", () => {
  const db = "postgres://svc:s3cret@db.internal:5432/app"
  const deploy = {
    DATABASE_URL: db,
    HOST: "0.0.0.0",
    ...DEPLOY,
  }
  assert.throws(() => loadConfig(deploy), /STORAGE=fs/)
  assert.throws(
    () => loadConfig({ ...deploy, STORAGE: "gcs" }),
    /IMAGE_BUCKET이 없다/
  )
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", STORAGE: "s3" }),
    /STORAGE는 fs · gcs · supabase 중 하나다/
  )
  const gcs = loadConfig({ ...deploy, ...GCS })
  assert.equal(gcs.imagePublicBase, "https://storage.googleapis.com/b-test")
  // 배포 형태의 사진 주소는 https만(IR-08)
  assert.throws(
    () =>
      loadConfig({
        ...deploy,
        ...GCS,
        IMAGE_PUBLIC_BASE: "http://cdn.example/m",
      }),
    /https가 아니다/
  )
  assert.equal(
    loadConfig({
      ...deploy,
      ...GCS,
      IMAGE_PUBLIC_BASE: "https://cdn.example/m",
    }).imagePublicBase,
    "https://cdn.example/m"
  )
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", REVIEW_MODE: "1", ...GCS }),
    /검토 모드는 STORAGE=fs/
  )
  assert.equal(
    loadConfig({
      DATABASE_URL: "x",
      PORT: "9090",
      IMAGE_PUBLIC_BASE: "http://img.local/m/",
    }).imagePublicBase,
    "http://img.local/m"
  )
  assert.equal(
    loadConfig({ DATABASE_URL: "x", PORT: "9090" }).imagePublicBase,
    "http://127.0.0.1:9090/media"
  )
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", IMAGE_PUBLIC_BASE: "nope" }),
    /IMAGE_PUBLIC_BASE/
  )
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", IMAGE_SWEEP: "2" }),
    /IMAGE_SWEEP/
  )
})

test("예약 작업 비밀(W7 1b) — 표면 비밀과 같으면 · 검토 모드면 · 두 작업이 다 켜져 있으면 멈춘다 · 배포 형태에서 작업을 끄면 필수", () => {
  const job = "j".repeat(40)
  const deploy = {
    DATABASE_URL: "postgres://svc:s3cret@db.internal:5432/app",
    HOST: "0.0.0.0",
    ...DEPLOY,
    ...GCS,
  }
  // 배포 형태에서 작업을 끄면(예약 작업으로 옮기면) 부를 길이 있어야 한다
  for (const off of [{ EXPIRE_JOB: "0" }, { IMAGE_SWEEP: "0" }])
    assert.throws(() => loadConfig({ ...deploy, ...off }), /JOB_SECRET이 없다/)
  const ok = loadConfig({
    ...deploy,
    EXPIRE_JOB: "0",
    IMAGE_SWEEP: "0",
    JOB_SECRET: job,
  })
  assert.equal(ok.jobSecret, job)
  // 두 작업을 프로세스 안에서 돌리는 배포(상시 서버)는 작업 비밀 없이 뜬다
  assert.equal(loadConfig(deploy).jobSecret, null)
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", JOB_SECRET: job }),
    /둘 다 켜져 있다/
  )
  assert.throws(
    () =>
      loadConfig({
        DATABASE_URL: "x",
        REVIEW_MODE: "1",
        EXPIRE_JOB: "0",
        JOB_SECRET: job,
      }),
    /REVIEW_MODE=1에서 JOB_SECRET/
  )
  for (const same of [
    { INTERNAL_SECRET: job },
    { INTERNAL_SECRET_WEB: job, INTERNAL_SECRET_ADMIN: "a".repeat(40) },
    { INTERNAL_SECRET_WEB: "w".repeat(40), INTERNAL_SECRET_ADMIN: job },
  ])
    assert.throws(
      () =>
        loadConfig({
          DATABASE_URL: "x",
          EXPIRE_JOB: "0",
          JOB_SECRET: job,
          ...same,
        }),
      (e: Error) => /표면 비밀/.test(e.message) && !e.message.includes(job)
    )
  assert.throws(
    () =>
      loadConfig({ DATABASE_URL: "x", EXPIRE_JOB: "0", JOB_SECRET: "short" }),
    /JOB_SECRET이 너무 짧다/
  )
})

test("공개 주소(메일 링크) — 배포 형태에서 없거나 https가 아니면 멈춘다 · 경로가 있으면 어디서든 멈춘다 · 끝 /는 지운다 · 로컬은 없어도 된다", () => {
  const deploy = {
    DATABASE_URL: "postgres://svc:s3cret@db.internal:5432/app",
    HOST: "0.0.0.0",
    ...DEPLOY,
    ...GCS,
  }
  for (const name of ["WEB_ORIGIN", "ADMIN_ORIGIN"]) {
    assert.throws(
      () => loadConfig({ ...deploy, [name]: "" }),
      new RegExp(`${name}이 없다`)
    )
    assert.throws(
      () => loadConfig({ ...deploy, [name]: "http://w.example" }),
      new RegExp(`${name}이 https가 아니다`)
    )
    assert.throws(
      () => loadConfig({ DATABASE_URL: "x", [name]: "https://w.example/app" }),
      /경로 없는 주소/
    )
    assert.throws(
      () => loadConfig({ DATABASE_URL: "x", [name]: "nope" }),
      /주소가 아니다/
    )
  }
  const c = loadConfig({ ...deploy, WEB_ORIGIN: "https://w.example/" })
  assert.equal(c.webOrigin, "https://w.example")
  assert.equal(c.adminOrigin, "https://admin.example")
  assert.equal(loadConfig({ DATABASE_URL: "x" }).webOrigin, null)
  assert.equal(
    loadConfig({ DATABASE_URL: "x", WEB_ORIGIN: "http://localhost:3000" })
      .webOrigin,
    "http://localhost:3000"
  )
})

test("메일 발송(W7 1c) — 주소 · 비밀은 둘 다 · https만 · 검토 모드면 멈춘다 · 다른 비밀과 같으면 멈춘다 · 배포 형태에서 필수", () => {
  const deploy = {
    DATABASE_URL: "postgres://svc:s3cret@db.internal:5432/app",
    HOST: "0.0.0.0",
    ...DEPLOY,
    ...GCS,
  }
  const secret = "m".repeat(40)
  assert.throws(
    () => loadConfig({ ...deploy, MAIL_URL: "", MAIL_SECRET: "" }),
    /MAIL_URL · MAIL_SECRET이 없다/
  )
  for (const half of [
    { MAIL_URL: "https://s.example/exec" },
    { MAIL_SECRET: secret },
  ])
    assert.throws(
      () => loadConfig({ DATABASE_URL: "x", ...half }),
      /둘 다 넣는다/
    )
  const local = (MAIL_URL: string, more = {}) =>
    loadConfig({ DATABASE_URL: "x", MAIL_URL, MAIL_SECRET: secret, ...more })
  assert.throws(() => local("http://s.example/exec"), /https가 아니다/)
  assert.throws(() => local("nope"), /주소가 아니다/)
  assert.throws(
    () => local("https://s.example/exec", { REVIEW_MODE: "1" }),
    /REVIEW_MODE=1에서 MAIL_URL/
  )
  assert.throws(
    () => local("https://s.example/exec", { INTERNAL_SECRET: secret }),
    (e: Error) =>
      /다른 공유 비밀과 같다/.test(e.message) && !e.message.includes(secret)
  )
  const c = local("https://s.example/exec")
  assert.equal(c.mailUrl, "https://s.example/exec")
  assert.equal(c.mailSecret, secret)
  assert.equal(loadConfig(deploy).mailUrl, DEPLOY.MAIL_URL)
})

// ── 데모 전환(계약 1.14.0 · docs/데모-배포.md) ─────────────────────────

/** Vercel 데모 배포의 값 — 함수라 HOST가 없다 · 타이머가 없어 두 작업은 0 · 메일 없음 · 저장소 Supabase */
const JOB = "j".repeat(40)
const SUPA = {
  STORAGE: "supabase",
  IMAGE_BUCKET: "product-images",
  SUPABASE_URL: "https://abcd.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_" + "k".repeat(30),
}
const VERCEL_DEMO = {
  DATABASE_URL:
    "postgres://postgres.abcd:pw@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres",
  VERCEL: "1",
  INTERNAL_SECRET_WEB: "w".repeat(32),
  INTERNAL_SECRET_ADMIN: "a".repeat(32),
  WEB_ORIGIN: "https://web.example",
  ADMIN_ORIGIN: "https://admin.example",
  EXPIRE_JOB: "0",
  IMAGE_SWEEP: "0",
  JOB_SECRET: JOB,
  DEMO_MODE: "1",
  DEMO_PASSWORD: "demo2026",
  ...SUPA,
}

test("배포 표시 — HOST가 없어도 VERCEL=1 · DEPLOY=1이면 배포 가드가 돈다(로컬 DB 계정 · 표면 비밀 · 검토 모드 · fs · https) · 그 밖 값은 표시가 아니다", () => {
  const local = "postgres://app:app@127.0.0.1:54320/app"
  for (const [mark, env] of [
    ["VERCEL=1", { VERCEL: "1" }],
    ["DEPLOY=1", { DEPLOY: "1" }],
  ] as const) {
    const base = {
      DATABASE_URL: "postgres://svc:s3cret@db.internal:5432/app",
      ...env,
      ...DEPLOY,
      ...GCS,
      EXPIRE_JOB: "0",
      IMAGE_SWEEP: "0",
      JOB_SECRET: JOB,
    }
    const c = loadConfig(base)
    assert.equal(c.deploy, true, mark)
    assert.equal(c.host, "127.0.0.1")
    assert.throws(
      () => loadConfig({ ...base, DATABASE_URL: local }),
      new RegExp(`배포\\(${mark}\\)에서 DATABASE_URL이 로컬 개발 DB 계정`)
    )
    assert.throws(
      () =>
        loadConfig({
          ...base,
          INTERNAL_SECRET_WEB: "",
          INTERNAL_SECRET_ADMIN: "",
        }),
      /INTERNAL_SECRET_WEB · INTERNAL_SECRET_ADMIN이 없다/
    )
    assert.throws(
      () => loadConfig({ ...base, REVIEW_MODE: "1", JOB_SECRET: "" }),
      /REVIEW_MODE=1/
    )
    assert.throws(
      () => loadConfig({ ...base, STORAGE: "fs" }),
      /STORAGE=fs — 이미지가 인스턴스와 함께 사라진다/
    )
    assert.throws(
      () => loadConfig({ ...base, WEB_ORIGIN: "http://web.example" }),
      /https가 아니다/
    )
    assert.throws(
      () => loadConfig({ ...base, MAIL_URL: "", MAIL_SECRET: "" }),
      /MAIL_URL · MAIL_SECRET이 없다/
    )
  }
  // 0 · 빈 값은 표시가 아니다(로컬 그대로)
  for (const env of [{ VERCEL: "0" }, { DEPLOY: "" }, { VERCEL: "true" }])
    assert.equal(loadConfig({ DATABASE_URL: local, ...env }).deploy, false)
  // HOST 표시는 지금 그대로(GCP)
  assert.equal(
    loadConfig({
      DATABASE_URL: "postgres://svc:s3cret@db.internal:5432/app",
      HOST: "0.0.0.0",
      ...DEPLOY,
      ...GCS,
    }).deploy,
    true
  )
})

test("VERCEL=1 — 함수에는 5분 타이머가 없다 · EXPIRE_JOB · IMAGE_SWEEP이 켜져 있으면 멈춘다", () => {
  for (const on of [{ EXPIRE_JOB: "1" }, { IMAGE_SWEEP: "1" }])
    assert.throws(
      () => loadConfig({ ...VERCEL_DEMO, ...on }),
      /VERCEL=1에서 EXPIRE_JOB · IMAGE_SWEEP이 켜져 있다/
    )
})

test("DB_PREPARE — 기본 1(준비 문장) · 0이면 끔(트랜잭션 풀러) · 그 밖은 멈춘다", () => {
  assert.equal(loadConfig({ DATABASE_URL: "x" }).dbPrepare, true)
  assert.equal(
    loadConfig({ DATABASE_URL: "x", DB_PREPARE: "0" }).dbPrepare,
    false
  )
  for (const DB_PREPARE of ["2", "false"])
    assert.throws(
      () => loadConfig({ DATABASE_URL: "x", DB_PREPARE }),
      /DB_PREPARE/
    )
})

test("데모 모드 — Vercel 데모 값으로 뜬다(메일 없이) · 검토 모드와 함께면 · 비밀번호가 없거나 약하면 · 작업 비밀이 없으면 멈춘다 · 0/1만", () => {
  const c = loadConfig(VERCEL_DEMO)
  assert.equal(c.demoMode, true)
  assert.equal(c.demoPassword, "demo2026")
  assert.equal(c.mailUrl, null)
  assert.equal(c.deploy, true)
  // 검토 모드와 함께 — 배포에서는 배포 가드가 먼저 멈추고, 로컬에서도 멈춘다
  assert.throws(
    () => loadConfig({ ...VERCEL_DEMO, REVIEW_MODE: "1" }),
    /REVIEW_MODE=1/
  )
  assert.throws(
    () =>
      loadConfig({
        DATABASE_URL: "x",
        DEMO_MODE: "1",
        DEMO_PASSWORD: "demo2026",
        REVIEW_MODE: "1",
      }),
    /DEMO_MODE=1과 REVIEW_MODE=1/
  )
  for (const DEMO_PASSWORD of ["", "abc1234", "abcdefgh", "12345678"])
    assert.throws(
      () => loadConfig({ ...VERCEL_DEMO, DEMO_PASSWORD }),
      /DEMO_PASSWORD가 없거나 약하다/
    )
  assert.throws(
    () => loadConfig({ ...VERCEL_DEMO, JOB_SECRET: "" }),
    /DEMO_MODE=1인데 JOB_SECRET이 없다/
  )
  assert.throws(
    () => loadConfig({ ...VERCEL_DEMO, DEMO_MODE: "yes" }),
    /DEMO_MODE는 0 또는 1/
  )
  // 데모가 아니면 지금과 같다 — 비밀번호를 넣어도 읽지 않는다 · 배포는 메일 필수
  const off = loadConfig({ DATABASE_URL: "x", DEMO_PASSWORD: "demo2026" })
  assert.equal(off.demoMode, false)
  assert.equal(off.demoPassword, null)
  // 로컬 데모(시험 · 되돌림 실측) — 작업이 다 켜져 있어도 작업 비밀을 받는다(되돌림 경로)
  assert.equal(
    loadConfig({
      DATABASE_URL: "x",
      DEMO_MODE: "1",
      DEMO_PASSWORD: "demo2026",
      JOB_SECRET: JOB,
    }).jobSecret,
    JOB
  )
})

test("STORAGE=supabase — 버킷 · 주소 · 비밀 키 필수 · 공개 주소 기본값 · 주소는 경로 없이 · 키는 오류 글에 없다", () => {
  const c = loadConfig(VERCEL_DEMO)
  assert.equal(c.storage, "supabase")
  assert.equal(c.supabaseUrl, "https://abcd.supabase.co")
  assert.equal(
    c.imagePublicBase,
    "https://abcd.supabase.co/storage/v1/object/public/product-images"
  )
  for (const miss of [
    { IMAGE_BUCKET: "" },
    { SUPABASE_URL: "" },
    { SUPABASE_SECRET_KEY: "" },
  ])
    assert.throws(
      () => loadConfig({ ...VERCEL_DEMO, ...miss }),
      (e: Error) =>
        /IMAGE_BUCKET|SUPABASE_URL · SUPABASE_SECRET_KEY/.test(e.message) &&
        !e.message.includes(SUPA.SUPABASE_SECRET_KEY)
    )
  assert.throws(
    () =>
      loadConfig({
        ...VERCEL_DEMO,
        SUPABASE_URL: "https://abcd.supabase.co/x",
      }),
    /경로 없는 주소/
  )
  assert.throws(
    () =>
      loadConfig({ ...VERCEL_DEMO, SUPABASE_URL: "http://abcd.supabase.co" }),
    /https가 아니다/
  )
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", STORAGE: "s3" }),
    /STORAGE는/
  )
  // 검토 모드는 fs만(리셋이 버킷에 고아 파일)
  assert.throws(
    () => loadConfig({ DATABASE_URL: "x", REVIEW_MODE: "1", ...SUPA }),
    /REVIEW_MODE=1에서 STORAGE=supabase/
  )
})
