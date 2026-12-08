-- 계약 1.10.0 CSV 가져오기 엔진(변경안 2절 · 요청서 1-① · 3) — 공급가 · 주문 미리 보기 결과. 반영(token)은 만든 관리자만 · 10분 ·
-- 지문은 파일이 건드리는 줄만(거래처 판 번호 · 상품 재고 · 가격 · 판매) — 상품 올리기의 「표 전체 md5」처럼 주문 한 건에 깨지지 않게
create table excel_uploads (
  token text primary key,
  kind text not null check (kind in ('prices', 'orders')),
  admin_id text not null,
  at timestamptz not null,
  has_errors boolean not null,
  fingerprint jsonb not null,
  plan jsonb not null
);
create index excel_uploads_at on excel_uploads (at);
