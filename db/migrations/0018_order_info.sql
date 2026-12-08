-- 계약 1.10.0 주문 · 결제 정보(변경안 7절) — 관리자 일괄 등록 출처 · 만든 관리자(요청서 3) · 환불 처리자(R18) · 카드 영수증 주소(단골-15) ·
-- 입금 계좌 사본(N01 — 운영 설정을 바꿔도 접수된 주문의 계좌는 그대로 · 옛 무통장 주문은 지금 설정 값으로 채움) · 이력 사건 줄(마-11)
alter table orders drop constraint orders_price_source_check;
alter table orders add constraint orders_price_source_check check (price_source in ('cart', 'quote', 'admin'));
alter table orders
  add column created_by text,
  add column refunded_by text,
  add column receipt_url text,
  add column deposit_to jsonb;
update orders o set deposit_to = jsonb_build_object('bank', s.deposit_bank, 'number', s.deposit_number, 'holder', s.deposit_holder)
  from app_settings s where o.pay_method = 'transfer';
alter table order_history
  add column event text not null default 'status'
    check (event in ('status', 'shipment_updated', 'claim_rejected', 'claim_withdrawn', 'refunded'));
