-- 계약 1.10.0 상품 공개 대상(요청서 2 · 결정 ③ ④) — all 모두(지금과 같음 · 기본) · selected 고른 거래처에게만(손님 · 승인 전 계정에게는 숨김)
alter table products
  add column audience text not null default 'all' check (audience in ('all', 'selected'));
create table product_audience (
  product_id text not null references products (id) on delete cascade,
  account_id text not null references accounts (id) on delete cascade,
  primary key (product_id, account_id)
);
create index product_audience_account on product_audience (account_id);
