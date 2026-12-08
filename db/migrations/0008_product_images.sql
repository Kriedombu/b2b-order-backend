-- 상품 이미지(계약 1.4.0 · docs/이미지-설계안.md §2-1 · 사용자 결정 2026-10-27 — 상품당 5장)
-- 키는 서버가 정하고 바꾸지 않는다(교체는 새 키). 파일은 저장소(src/storage.ts)에 두고 이 표에는 키 · 상품 · 자리만
-- 자리 1 = 대표. 같은 상품에 같은 자리는 하나 — 순서를 한 문장으로 다시 쓸 수 있게 커밋 때 검사(deferrable). 자리 1 ~ 5와 함께 「상품당 5장」을 DB가 지킨다(절대 규칙 6)
-- products에는 칸을 더하지 않는다 — 엑셀 미리 보기 지문(src/admin/excel.ts — products 줄 전체 md5)이 사진만 바꿔도 흔들리지 않게
create table product_images (
  key text primary key check (key ~ '^i_[a-z2-7]{26}$'),
  product_id text not null references products (id),
  position smallint not null check (position between 1 and 5),
  created_by text not null,
  created_at timestamptz not null,
  constraint product_images_slot unique (product_id, position) deferrable initially deferred
);

-- 삭제 큐 — 지울 파일의 키와 지울 시각. 참조를 지우는 트랜잭션 안에서 넣는다(⑦ 유예 8일 — Cloud SQL 백업 · PITR 7일보다 길게)
-- upload: 올리기 전에 먼저 넣는 줄(선행 큐 줄 — 붙이면 지운다 · 붙지 못하면 그대로 지워진다) · detached: 빼거나 바꾼 사진 · failed: 저장소 쓰기 실패
create table image_delete_queue (
  key text primary key,
  due_at timestamptz not null,
  reason text not null check (reason in ('upload', 'detached', 'failed'))
);
create index image_delete_queue_due on image_delete_queue (due_at);
