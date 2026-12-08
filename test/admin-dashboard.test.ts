// 대시보드 처리할 일(계약 1.8.0 R10 · R17) — 아홉, 정한 순서. 출고 준비 대기(결제 완료 주문) · 환불 대기(결제 refund_pending)를 더했다
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import { adminCaller, useShop } from "./shop-helpers.ts"

const { app, reset } = await useShop()
const admin = adminCaller(app)
beforeEach(reset)

test("처리할 일 아홉 — 수와 목록 주소(시드: 결제 완료 or-04 · or-15 · 환불 대기 or-12) · empty는 모두 0", async () => {
  const d = (await admin("/dashboard")).body as {
    todo: { key: string; count: number; href: string }[]
  }
  assert.deepEqual(
    d.todo.map((t) => [t.key, t.count, t.href]),
    [
      ["signups", 1, "/signups?status=pending"],
      ["quotes", 1, "/quotes?status=requested"],
      ["transfers", 2, "/payments?method=transfer&status=pending"],
      ["prepares", 2, "/orders?status=paid"],
      ["shipments", 1, "/orders?status=preparing"],
      ["cancels", 1, "/orders?status=cancel_requested"],
      ["returns", 1, "/orders?status=return_requested"],
      ["refunds", 1, "/payments?status=refund_pending"],
      ["inquiries", 1, "/inquiries?status=waiting"],
    ]
  )
  const empty = (await admin("/dashboard", undefined, undefined, "empty"))
    .body as { todo: { count: number }[] }
  assert.equal(empty.todo.length, 9)
  assert.ok(empty.todo.every((t) => t.count === 0))
})
