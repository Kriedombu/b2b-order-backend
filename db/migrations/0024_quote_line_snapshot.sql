-- 계약 1.12.0 가 — 견적 줄에 요청 때 품목 사본(6차 고침 10). 주문 줄(order_lines)과 같은 이름 · 꼴.
-- 기존 줄은 지금 상품 값으로 채운다. 상품이 없는 줄은 외래 키(quote_lines.product_id → products · 지우기 막음)로 생길 수 없다 —
-- 그래도 남으면 not null에서 걸려 이 마이그레이션 전체가 되돌려진다(추정으로 채우지 않고 멈춘다)
alter table quote_lines
  add column sku text,
  add column name text,
  add column spec text,
  add column pack_per integer,
  add column pack_unit text;

update quote_lines l
set sku = p.sku, name = p.name, spec = p.spec, pack_per = p.pack_per, pack_unit = p.pack_unit
from products p
where p.id = l.product_id;

alter table quote_lines
  alter column sku set not null,
  alter column name set not null,
  alter column spec set not null,
  alter column pack_per set not null,
  alter column pack_unit set not null,
  add constraint quote_lines_pack_per_check check (pack_per >= 1);
