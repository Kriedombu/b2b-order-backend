-- 계약 1.10.0 요청 처리 흐름(변경안 4절) — 취소 · 반품 요청 기록(거절 · 거둠 · 다시 요청해도 앞 요청이 남음) · 견적 거절 · 거둠 · 답 칸 · 전환 시각 ·
-- 취소된 견적 주문 뒤 같은 견적 되살림(요청서 9-⑤ · 결정 ⑧)

-- 요청 기록 — orders.claim_* 칸은 「열린 요청」 거울로 남긴다(옛 코드 · 화면 그대로). prev_status = 요청 전 상태(거절 · 거둠이면 여기로)
create table order_claims (
  id bigint generated always as identity primary key,
  order_id text not null references orders (id) on delete cascade,
  kind text not null check (kind in ('cancel', 'return')),
  reason text not null,
  refund_account jsonb,
  requested_at timestamptz not null,
  requested_by text not null check (requested_by in ('dealer', 'staff')),
  prev_status text not null,
  outcome text check (outcome in ('done', 'rejected', 'withdrawn')),
  outcome_reason text,
  outcome_at timestamptz,
  outcome_by text
);
create index order_claims_order on order_claims (order_id, id desc);
-- 열린 요청은 주문마다 하나(「같은 대상에 하나만」은 제약으로 — 절대 규칙 6)
create unique index order_claims_one_open on order_claims (order_id) where outcome is null;

-- 지금 있는 요청을 옮긴다 — 요청 중이면 열린 요청(요청 전 상태는 이력에서 요청 줄 바로 앞 상태) · 끝났으면 done
insert into order_claims (order_id, kind, reason, refund_account, requested_at, requested_by, prev_status, outcome, outcome_at)
select o.id, o.claim_kind, coalesce(o.claim_reason, ''), o.claim_refund_account, o.claim_requested_at, o.claim_by,
  coalesce(
    (select h.status from order_history h where h.order_id = o.id
       and h.status not in ('cancel_requested', 'return_requested', 'canceled', 'returned', 'auto_canceled')
       order by h.id desc limit 1),
    case when o.claim_kind = 'return' then 'shipped' else 'paid' end),
  case when o.status in ('cancel_requested', 'return_requested') then null else 'done' end,
  case when o.status in ('cancel_requested', 'return_requested') then null else o.claim_requested_at end
from orders o where o.claim_kind is not null and o.claim_requested_at is not null;

-- 견적 — 거절 · 거둠 · 담당자 답 · 전환 시각
alter table quotes drop constraint quotes_status_check;
alter table quotes add constraint quotes_status_check
  check (status in ('requested', 'offered', 'converted', 'rejected', 'withdrawn'));
alter table quotes
  add column reject_reason text,
  add column reply text,
  add column converted_at timestamptz;
update quotes q set converted_at = o.placed_at from orders o where q.order_id = o.id;

-- 견적서 하나에 살아 있는 전환 주문 하나 — 취소된 주문은 세지 않는다(같은 견적으로 다시 주문)
drop index orders_one_per_quote;
create unique index orders_one_per_quote on orders (quote_id)
  where quote_id is not null and status not in ('canceled', 'auto_canceled');

-- 견적에서 온 주문이 취소되면 견적을 견적서 받음으로 되돌린다(유효 기한 안이면 다시 전환 — 지났으면 조회 때 「기한 지남」).
-- 취소 길이 넷(거래처 바로 취소 · 담당자 취소 · 취소 요청 완료 · 입금 기한 자동 취소)이라 한 곳(트리거)에서 지킨다
create function quote_revive() returns trigger language plpgsql as $$
begin
  if new.quote_id is not null and new.status in ('canceled', 'auto_canceled')
     and old.status not in ('canceled', 'auto_canceled') then
    update quotes set status = 'offered', order_id = null, converted_at = null
      where id = new.quote_id and order_id = new.id and status = 'converted';
  end if;
  return new;
end $$;
create trigger orders_quote_revive after update of status on orders
  for each row execute function quote_revive();
