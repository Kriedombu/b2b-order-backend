// 예약 작업 주소는 이 프로세스가 돌리지 않는 작업만 연다(W7 1b) — 입금 기한은 프로세스 안(EXPIRE_JOB 기본 켬) · 사진 정리만 예약 작업(IMAGE_SWEEP=0)
import assert from "node:assert/strict"
import { test } from "node:test"

import { useTestDb } from "./helpers.ts"

const JOB = "j".repeat(40)
Object.assign(process.env, {
  REVIEW_MODE: "0",
  IMAGE_SWEEP: "0",
  JOB_SECRET: JOB,
})
const { app } = await useTestDb()

const post = (path: string) =>
  app.request(path, { method: "POST", headers: { "x-internal-secret": JOB } })

test("EXPIRE_JOB이 켜져 있으면 /jobs/expire는 없는 주소 · /jobs/sweep은 열림", async () => {
  assert.equal((await post("/jobs/expire")).status, 404)
  assert.equal((await post("/jobs/sweep")).status, 200)
})
