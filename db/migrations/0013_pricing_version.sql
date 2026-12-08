-- 거래처 가격 조건 판 번호(계약 1.8.0 라-11 · 결정 12-5 · AccountDetail.pricingVersion) — 등급 · 할인율 · 판매 가능 상품 · 상품별 공급가 전체에 하나.
-- 가격 연산(setAccountPricing)이 바뀐 값이 있을 때 1 올린다. 요청의 expectedPricingVersion과 다르면 409 PRICING_CHANGED — 판정은 거래처 줄을 잠근 뒤(절대 규칙 6)
alter table accounts
  add column pricing_version integer not null default 1
    check (pricing_version >= 1);
