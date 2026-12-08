-- 담당자 주문 취소(계약 1.8.0 Q09 · Claim.requestedBy) — 취소 · 반품 요청을 누가 만들었나. dealer 거래처 요청(지금까지 전부) · staff 담당자 취소(adminCancelOrder — 요청 단계 없이 바로 취소)
alter table orders
  add column claim_by text not null default 'dealer'
    check (claim_by in ('dealer', 'staff'));
