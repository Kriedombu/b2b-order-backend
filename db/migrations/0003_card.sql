-- W5 A5 카드(토스페이먼츠) — 승인된 결제의 결제 키(취소 · 조회에 쓴다). 무통장 · 미결제는 null
alter table orders add column pay_key text;
