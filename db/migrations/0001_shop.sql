-- 대런패키징 거래처 주문 — W4b 얇은 한 줄(상품 목록 조회 + 주문 제출)에 필요한 표. W5가 표를 더한다(배너 · 공지 · 문의 · 가입 기록 …)
-- 시드는 사용자 웹 목 데이터의 사본(db/seed/data.json — src/seed.ts). 「같은 대상에 하나만」 · 「한도」는 제약 · 행 잠금으로 지킨다(docs/adr/0001-concurrency-guarded-by-database.md)
-- 돈은 원 단위 정수(integer — 주문 한 건 합계가 21억을 넘지 않는다는 가정 · 계약 「돈은 원 단위 정수」)

-- 운영 설정(계약 Settings · 어드민 M13) — 한 줄
create table app_settings (
  id integer primary key check (id = 1),
  transfer_deadline_days integer not null check (transfer_deadline_days >= 1),
  return_period_days integer not null check (return_period_days >= 1),
  quote_valid_days integer not null check (quote_valid_days >= 1),
  vat_rate numeric(4, 3) not null check (vat_rate >= 0 and vat_rate < 1),
  deposit_bank text not null,
  deposit_number text not null,
  deposit_holder text not null,
  -- 약관 · 개인정보 처리방침의 지금 판 [{ doc, version, title }]
  documents jsonb not null
);

-- 등급(A18 — 권한만 정하고 가격은 정하지 않는다)
create table grades (
  id text primary key,
  name text not null,
  can_quote boolean not null,
  can_card boolean not null,
  can_transfer boolean not null
);

create table categories (
  id text primary key,
  name text not null,
  icon text not null,
  -- 목록에 나가는 순서(목 데이터 순서)
  position integer not null unique
);

create table accounts (
  id text primary key,
  email text not null,
  status text not null check (status in ('pending', 'rejected', 'approved', 'withdrawn')),
  reject_reason text,
  grade_id text references grades (id),
  company_name text not null,
  biz_no text not null check (biz_no ~ '^[0-9]{10}$'),
  ceo text not null,
  address text not null,
  phone text not null,
  manager_name text not null,
  manager_phone text not null,
  manager_email text not null,
  -- 거래처 할인율(A5 둘째) — 0이면 없음
  discount_rate numeric(5, 4) not null default 0 check (discount_rate >= 0 and discount_rate < 1),
  -- 판매 가능 상품(A4): offer_all이면 offer_except 말고 모두, 아니면 offer_categories의 분류만
  offer_all boolean not null,
  offer_except text[] not null default '{}',
  offer_categories text[] not null default '{}',
  -- scrypt(src/password.ts) — 평문을 두지 않는다
  password_hash text not null,
  -- 외부 시스템 코드(R44 「데이터 구조」 — 계약에는 칸이 없다 · 비워 둘 수 있다)
  external_code text,
  -- 검토 막대에 보이는 짧은 설명(계약 밖 · 목 데이터 그대로)
  review_short text not null default '',
  review_story text not null default ''
);

create table products (
  id text primary key,
  sku text not null unique,
  name text not null check (char_length(name) <= 100),
  category_id text not null references categories (id),
  spec text not null,
  material text not null,
  description text not null,
  pack_per integer not null check (pack_per >= 1),
  pack_unit text not null,
  moq integer not null check (moq >= 1),
  step integer not null check (step >= 1),
  -- MOQ는 주문 단위의 배수(A6)
  check (moq % step = 0),
  -- 기본가 — 묶음 하나 · 부가세 별도
  list_price integer not null check (list_price >= 1),
  -- 재고(묶음) — 화면에는 있음 · 적음 · 없음만(A21). 음수가 되지 않는 것을 DB가 지킨다(A27 — 동시 주문)
  stock_qty integer not null check (stock_qty >= 0),
  low_stock integer not null check (low_stock >= 0),
  is_new boolean not null,
  is_pick boolean not null,
  returnable boolean not null,
  discontinued boolean not null,
  external_code text
);

-- 거래처 상품별 공급가(A5 첫째) — 묶음 하나
create table account_prices (
  account_id text not null references accounts (id) on delete cascade,
  product_id text not null references products (id) on delete cascade,
  pack_price integer not null check (pack_price >= 1),
  primary key (account_id, product_id)
);

-- 장바구니(A30 — 서버에 저장). 줄 순서는 담은 순서(seq)
create table cart_lines (
  account_id text not null references accounts (id) on delete cascade,
  product_id text not null references products (id) on delete cascade,
  quantity integer not null check (quantity >= 1),
  -- 담을 때 묶음 가격(A7 — 지금과 다르면 줄 알림)
  priced_at integer,
  seq bigint generated always as identity,
  primary key (account_id, product_id)
);

-- 견적함(머리글 수 · W5에서 명령)
create table quote_basket_lines (
  account_id text not null references accounts (id) on delete cascade,
  product_id text not null references products (id) on delete cascade,
  quantity integer not null check (quantity >= 1),
  seq bigint generated always as identity,
  primary key (account_id, product_id)
);

-- 견적 — 기한 지남(expired)은 저장하지 않고 조회 때 계산(A8)
create table quotes (
  id text primary key,
  number text not null unique,
  account_id text not null references accounts (id),
  status text not null check (status in ('requested', 'offered', 'converted')),
  requested_at timestamptz not null,
  memo text,
  valid_until timestamptz,
  order_id text
);

create table quote_lines (
  quote_id text not null references quotes (id) on delete cascade,
  line_no integer not null,
  product_id text not null references products (id),
  quantity integer not null check (quantity >= 1),
  quoted_pack_price integer check (quoted_pack_price >= 0),
  primary key (quote_id, line_no)
);

create table orders (
  id text primary key,
  number text not null unique,
  account_id text not null references accounts (id),
  status text not null check (status in ('awaiting_payment', 'paid', 'preparing', 'shipped', 'canceled', 'auto_canceled', 'cancel_requested', 'return_requested', 'returned')),
  placed_at timestamptz not null,
  subtotal integer not null,
  vat integer not null,
  shipping_fee integer not null,
  total integer not null,
  ship_receiver text not null,
  ship_phone text not null,
  ship_zip text not null check (ship_zip ~ '^[0-9]{5}$'),
  ship_address text not null,
  ship_detail text,
  memo text,
  price_source text not null check (price_source in ('cart', 'quote')),
  quote_id text references quotes (id),
  pay_method text not null check (pay_method in ('transfer', 'card')),
  pay_status text not null check (pay_status in ('pending', 'paid', 'failed', 'canceled', 'refund_pending', 'refunded')),
  paid_at timestamptz,
  fail_reason text,
  -- 결제 기한(A40) — 주문할 때 저장한다(운영 설정을 바꿔도 이미 낸 주문은 그대로 — 어드민 CC-34)
  pay_deadline timestamptz not null,
  ship_carrier text,
  ship_tracking_no text,
  ship_tracking_url text,
  shipped_at timestamptz,
  claim_kind text check (claim_kind in ('cancel', 'return')),
  claim_reason text,
  claim_refund_account jsonb,
  claim_requested_at timestamptz,
  -- 주문 때 동의한 약관 판(A37 스냅샷 · 검수 7-1 — 판 · 시각을 남긴다) [{ doc, version, at }]
  agreements jsonb not null default '[]',
  external_code text
);
-- 견적서 하나에 전환 한 번(A8) — 같은 견적서로 두 주문이 함께 와도 하나만
create unique index orders_one_per_quote on orders (quote_id) where quote_id is not null;
create index orders_account_placed on orders (account_id, placed_at desc, id desc);

-- 얼린 줄(A37) — 상품을 고치거나 지워도 그대로
create table order_lines (
  order_id text not null references orders (id) on delete cascade,
  line_no integer not null,
  product_id text not null,
  sku text not null,
  name text not null,
  spec text not null,
  pack_per integer not null,
  pack_unit text not null,
  pack_price integer not null,
  quantity integer not null check (quantity >= 1),
  line_total integer not null,
  returnable boolean not null,
  primary key (order_id, line_no)
);

-- 상태 이력 — 되돌린 줄도 남는다(어드민 CC-10)
create table order_history (
  id bigint generated always as identity primary key,
  order_id text not null references orders (id) on delete cascade,
  status text not null,
  at timestamptz not null
);
create index order_history_order on order_history (order_id, id);

-- 새 번호 — 시드 id 가장 큰 번호 다음부터(src/seed.ts가 맞춘다 — 목 데이터 id는 연속이 아니다: or-21)
create sequence order_seq;
create sequence quote_seq;

-- 세션 — 쿠키 값(무작위 토큰)의 sha256만 둔다. 시험 데이터 리셋에도 남는다(목과 같게 — 게이트가 받은 쿠키를 리셋 사이에 다시 쓴다)
create table sessions (
  token_hash text primary key,
  account_id text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- 재전송(Idempotency-Key) — 범위 · 키마다 처음 결과. 같은 키가 동시에 오면 둘째는 첫째가 끝날 때까지 이 줄에서 기다린다
create table idempotency_keys (
  scope text not null,
  key text not null,
  fingerprint text not null,
  status integer not null,
  -- 처음 응답 본문(JSON 글 그대로 — jsonb는 키 순서를 바꿔 「처음 결과 그대로」가 깨진다)
  body text,
  created_at timestamptz not null default now(),
  primary key (scope, key)
);

-- 보낼 메일(A16) — W4b는 쌓기만(실제 발송 수단은 W5 · 시험 약속 testListMails가 읽는다)
create table mail_outbox (
  id bigint generated always as identity primary key,
  to_addr text not null,
  subject text not null,
  body text not null,
  sent_at timestamptz not null
);

-- 시험 시계(시험 약속 testSetClock — 검토 모드에서만 읽는다) — 고정 시각 또는 실제 시각에서 옮긴 ms
create table review_clock (
  id integer primary key check (id = 1),
  fixed_ms bigint,
  shift_ms bigint not null default 0
);
insert into review_clock (id) values (1);
