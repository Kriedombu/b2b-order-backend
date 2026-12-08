// 시드 CLI 가드 — pnpm db:seed는 업무 표를 모두 지운다. 로컬 개발 DB 계정이 아니면 DB에 닿기 전에 멈춘다(W6)
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"

import { seedRefusal } from "../src/seed.ts"

test("로컬 개발 DB 계정(app:app)은 넣는다 · 다른 계정은 SEED_CONFIRM=<DB 이름>이 있어야 · 값은 글에 없다", () => {
  assert.equal(
    seedRefusal({ DATABASE_URL: "postgres://app:app@127.0.0.1:54331/app_web" }),
    null
  )
  const prod = "postgres://naran:s3cret-pw@db.example.com:5432/naran"
  const r = seedRefusal({ DATABASE_URL: prod })
  assert.match(r ?? "", /SEED_CONFIRM=naran/)
  assert.doesNotMatch(r ?? "", /s3cret-pw/)
  assert.equal(seedRefusal({ DATABASE_URL: prod, SEED_CONFIRM: "naran" }), null)
  assert.notEqual(
    seedRefusal({ DATABASE_URL: prod, SEED_CONFIRM: "app" }),
    null
  )
  assert.match(seedRefusal({ DATABASE_URL: "nope" }) ?? "", /주소가 아니다/)
})

test("CLI — 운영처럼 보이는 DB면 닿기 전에 exit 1(지우지 않는다)", () => {
  const r = spawnSync(process.execPath, ["src/seed.ts"], {
    env: {
      ...process.env,
      // 닿지 않는 주소 — 가드가 없으면 연결을 시도하다 시간 초과로 실패한다(다른 글)
      DATABASE_URL: "postgres://naran:pw@127.0.0.1:1/naran",
      DB_CONNECT_TIMEOUT: "1",
      SEED_CONFIRM: "",
    },
    encoding: "utf8",
  })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /시드는 업무 표를 모두 지운다/)
})
