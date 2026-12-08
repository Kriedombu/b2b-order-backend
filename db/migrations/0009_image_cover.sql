-- 대표 사진을 순서와 따로(계약 1.5.0 · 사용자 결정 2026-10-27 — 「대표 이미지가 가장 첫번째 올 이유는 없을거 같아」)
-- 상품마다 대표는 하나 — 부분 고유 색인이 지킨다(절대 규칙 6). 「사진이 있으면 대표가 있다」는 상품 줄을 잠근 트랜잭션이 지킨다(src/images.ts)
-- products에 칸을 더하지 않는 이유는 0008과 같다(엑셀 미리 보기 지문)
alter table product_images add column cover boolean not null default false;
create unique index product_images_one_cover on product_images (product_id) where cover;

-- 1.4.0까지는 자리 1이 대표였다
update product_images set cover = true where position = 1;
