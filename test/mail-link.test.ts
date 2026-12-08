// 메일 속 링크(B-73 · W7) — 공개 주소(WEB_ORIGIN · ADMIN_ORIGIN)가 있으면 절대 주소. 비밀번호 재설정 메일 본문으로 본다(검토 모드 — 시험 약속이 메일을 읽는다)
import assert from "node:assert/strict"
import { test } from "node:test"

import { mailLink } from "../src/shop/mail.ts"
import { useShop } from "./shop-helpers.ts"

process.env.WEB_ORIGIN = "https://web.example/"
process.env.ADMIN_ORIGIN = "https://admin.example"
const { call, reset } = await useShop()

test("공개 주소가 있으면 링크는 절대 주소 — 표면마다 그 주소", () => {
  assert.equal(
    mailLink("shop", "/password-reset?token=t"),
    "https://web.example/password-reset?token=t"
  )
  assert.equal(
    mailLink("admin", "/invite#token=t"),
    "https://admin.example/invite#token=t"
  )
})

test("비밀번호 재설정 메일 — https://web.example/password-reset?token=…", async () => {
  await reset()
  const r = await call(null, "POST", "/api/password-reset/request", {
    email: "hanbit@example.com",
  })
  assert.equal(r.status, 202)
  const mails = (await call(null, "GET", "/api/review/mails")).body as {
    body: string
  }[]
  assert.match(
    mails.at(-1)!.body,
    /https:\/\/web\.example\/password-reset\?token=[\w-]+$/
  )
})
