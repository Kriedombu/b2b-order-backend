// 배포 시드는 견본 거래처를 잠근다 — 공개 주소에서 시드 비밀번호(test1234)로 로그인되면 안 된다. 로컬 · 검토 모드 시드는 그대로 로그인된다(판정 표)
import assert from "node:assert/strict"
import { test } from "node:test"

import { isLocalDb, seed, SEED_PASSWORD } from "../src/seed.ts"
import { useShop } from "./shop-helpers.ts"

const { app, sql } = await useShop()

const login = async (password: string) =>
  (
    await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "hanbit@example.com", password }),
    })
  ).status

test("lockAccounts면 견본 거래처는 시드 비밀번호로도 401 · 아니면 200", async () => {
  await seed(sql, Date.now())
  assert.equal(await login(SEED_PASSWORD), 200)
  await seed(sql, Date.now(), undefined, { lockAccounts: true })
  assert.equal(await login(SEED_PASSWORD), 401)
  assert.equal(await login("locked"), 401)
  await seed(sql, Date.now()) // 다음 시험 파일을 위해 되돌린다
})

test("로컬 DB 판정 — compose 계정만 로컬 · 그 밖(배포)은 잠근다", () => {
  assert.equal(isLocalDb("postgres://app:app@127.0.0.1:54331/app"), true)
  assert.equal(
    isLocalDb("postgres://b2b_stg_app:x@10.0.0.3:5432/b2b_stg"),
    false
  )
  assert.equal(isLocalDb("postgres://app:other@10.0.0.3:5432/app"), false)
})
