// 재전송(Idempotency-Key — 계약 머리 설명) — 같은 범위 · 같은 키 · 같은 본문이면 처음 결과 그대로, 같은 키를 다른 본문에 쓰면 422 IDEMPOTENCY_KEY_REUSED.
// 범위(scope)는 사용자 웹 목 remember와 같은 이름(계약 밖 — 인수인계 §4): 장바구니 · 주문 · 주문 명령 = 계정, 가입 = 전역, 다시 신청 · 탈퇴 = 세션 토큰
// 동시성은 DB가 지킨다: 명령과 키 기록이 한 트랜잭션이고, 키 줄을 먼저 넣는다(insert … on conflict do nothing).
//   같은 키가 동시에 오면 둘째의 insert는 첫째 트랜잭션이 끝날 때까지 기다렸다가(고유 키) 충돌 → 첫째가 남긴 처음 결과를 읽는다 — 명령은 한 번만 돈다.
//   첫째가 실패해 되돌려지면(던짐) 키 줄도 사라져 다시 보낼 수 있다
// 본문은 JSON 글 그대로 둔다(jsonb는 키 순서를 바꾼다 — 「처음 결과 그대로」는 글자까지 같아야 한다)
// 지문은 받은 본문을 JSON으로 읽은 값의 JSON.stringify(목과 같다 — 키 순서까지 같은 본문만 「같은 본문」)
import type { Sql, TransactionSql } from "postgres"

import { type Reply, common } from "./reply.ts"
import type { Settings } from "./contract-types.ts"

export async function remembered(
  sql: Sql,
  rules: Pick<Settings, "transferDeadlineDays" | "returnPeriodDays">,
  scope: string,
  key: string | null,
  payload: unknown,
  run: (tx: TransactionSql) => Promise<Reply>,
  /** 같은 키 · 다른 본문일 때 돌려줄 응답(어드민 문구) — 없으면 사용자 웹 문구 */
  reused?: Reply
): Promise<Reply> {
  if (!key) return sql.begin((tx) => run(tx))
  const fingerprint = JSON.stringify(payload ?? null)
  return sql.begin(async (tx) => {
    const mine = await tx`
      insert into idempotency_keys (scope, key, fingerprint, status)
      values (${scope}, ${key}, ${fingerprint}, 0)
      on conflict do nothing
      returning 1`
    if (!mine.length) {
      const [hit] = await tx<
        { fingerprint: string; status: number; body: string | null }[]
      >`select fingerprint, status, body from idempotency_keys where scope = ${scope} and key = ${key}`
      if (!hit || hit.fingerprint !== fingerprint)
        return (
          reused ??
          common(rules, 422, "IDEMPOTENCY_KEY_REUSED", "idempotency-key-reused")
        )
      return {
        status: hit.status,
        body: hit.body === null ? null : (JSON.parse(hit.body) as unknown),
      }
    }
    const r = await run(tx)
    await tx`
      update idempotency_keys
      set status = ${r.status}, body = ${r.body === null ? null : JSON.stringify(r.body)}
      where scope = ${scope} and key = ${key}`
    return r
  })
}

/** 재전송 기록에 남기지 않을 답 — run 안에서 던지면 트랜잭션 · 키 줄째 되돌아가고, 부르는 쪽이 바깥에서 잡아 reply로 답한다
 *  (같은 키로 다시 보내면 다시 돈다 — 결제 대행사 응답 없음 502 · 어드민 카드 결제 확인 · 담당자 취소 · 거래처 바로 취소) */
export class Unremembered extends Error {
  readonly reply: Reply
  constructor(reply: Reply) {
    super("unremembered")
    this.reply = reply
  }
}
