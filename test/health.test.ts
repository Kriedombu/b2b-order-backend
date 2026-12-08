import assert from "node:assert/strict"
import { test } from "node:test"

import { useTestDb } from "./helpers.ts"

const { app } = await useTestDb()

test("GET /health — 200 · DB까지 답한다", async () => {
  const res = await app.request("/health")
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { status: "ok", db: "ok" })
})
