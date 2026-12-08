// 운영 상태 조회(운영 명령 status — 지시 「R-05 가림 확인(DB 조회)」) — 배포 DB는 사설 IP라 맥에서 닿지 않는다. 수 · 불린만 낸다(주소 · 본문 · 토큰 값은 내지 않는다)
import type { Sql } from "postgres"

export async function opsStatus(sql: Sql) {
  const mails = await sql<{ status: string; n: number }[]>`
    select status, count(*)::int as n from mail_outbox group by status order by status`
  // 끝난 줄(보냄 · 그만둠)에 쓸 수 있는 토큰이 남았나 — 0이어야 한다(R-05) · 대기 중인 줄은 아직 보내야 하므로 남아 있다
  const [tokens] = await sql<{ exposed: number; masked: number }[]>`
    select count(*) filter (where body ~ 'token=[^*]')::int as exposed,
           count(*) filter (where body like '%token=***%')::int as masked
    from mail_outbox where status in ('sent', 'failed')`
  const [delivery] = await sql<{ last_ms: number | null }[]>`
    select (extract(epoch from delivered_at - sent_at) * 1000)::int as last_ms
    from mail_outbox where delivered_at is not null order by delivered_at desc limit 1`
  const [images] = await sql<{ rows: number; queue: number; due: number }[]>`
    select (select count(*)::int from product_images) as rows,
           (select count(*)::int from image_delete_queue) as queue,
           (select count(*)::int from image_delete_queue where due_at <= now()) as due`
  const [connections] = await sql<{ max: number; used: number }[]>`
    select current_setting('max_connections')::int as max,
           (select count(*)::int from pg_stat_activity) as used`
  return {
    mail: Object.fromEntries(mails.map((m) => [m.status, m.n])),
    /** 끝난 메일 본문에 남은 토큰 · 가려진 토큰 */
    token: tokens!,
    /** 마지막 메일이 쌓인 때부터 보낸 때까지 */
    lastDeliveryMs: delivery?.last_ms ?? null,
    images: images!,
    connections: connections!,
  }
}
