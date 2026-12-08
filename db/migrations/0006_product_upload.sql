-- W5 A4f — 상품 올리기(M12 · MA27) 미리 보기 결과. 반영(token)할 때 다시 쓴다 — 10분 · 미리 보기 뒤 상품이 바뀌면(지문이 다르면) 409 UPLOAD_STALE
-- 어드민 목은 프로세스 안 Map이었다 — 백엔드는 표에 두어 프로세스가 여럿이거나 다시 시작해도 같다
create table product_uploads (
  token text primary key,
  admin_id text not null,
  at timestamptz not null,
  -- 미리 보기 때 products 표 지문(md5) — 반영 때 같은 지문이어야 한다(표를 잠그고 비교)
  snapshot text not null,
  has_errors boolean not null,
  -- 새 상품(Product 모양) · 고칠 것 [{ id, next, changes }]
  creates jsonb not null,
  updates jsonb not null
);
