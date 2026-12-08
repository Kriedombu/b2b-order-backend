-- W5 A4b~ — 어드민 업무가 더 쓰는 칸
-- 등급 차례(목록 · 새 등급은 끝에) — 시드가 목 데이터 차례로 채운다
alter table grades add column position integer not null default 0;
-- 환불을 끝낸 때(MA14 — 순매출은 처리한 날에 뺀다 · 어드민만) · 담당자 메모(MA26 — 거래처에게는 안 보인다 · CC-09)
alter table orders
  add column refunded_at timestamptz,
  add column staff_memo text;
-- 견적서를 보낸 이력(어드민만 · 오래된 판부터 — W2 사용자 판정) [{ sentAt, sentBy, validUntil, lines: [{ productId, quotedPackPrice }] }]
alter table quotes add column offers jsonb not null default '[]';
