-- W5 A2 — 계정(가입 · 로그인 · 재설정 · 탈퇴 · 세금계산서 · 올린 파일) · 고객 지원(배너 · 공지 · FAQ · 문의) · 검토 도구(쪽 크기 상한)
-- 「같은 대상에 하나만」은 제약으로(docs/adr/0001-concurrency-guarded-by-database.md): 이메일은 탈퇴 계정까지 하나(목 EMAIL_TAKEN과 같다) · 사업자번호는 탈퇴가 아닌 계정 가운데 하나(BIZNO_TAKEN)

-- 가입 신청 기록(어드민 M02 — CC-13) · 동의 기록(검수 7-1 · W3-20 — 문서 · 판 · 시각) · 세금계산서 정보(A17)
alter table accounts
  add column applied_at timestamptz,
  add column biz_cert_file_id text,
  add column biz_cert_name text,
  add column biz_cert_size integer,
  add column biz_cert_type text,
  add column previous_reject_reason text,
  add column agreements jsonb not null default '[]',
  add column tax_info jsonb;
create unique index accounts_email_one on accounts (lower(email));
create unique index accounts_bizno_one on accounts (biz_no) where status <> 'withdrawn';

-- 올린 파일(사업자등록증 — PDF · JPG · PNG · 10MB) — 내용까지 DB에(W5 로컬 · 배포에서 객체 저장소로 옮길지는 W7)
create table uploads (
  id text primary key,
  name text not null,
  size integer not null check (size > 0 and size <= 10485760),
  content_type text not null check (content_type in ('application/pdf', 'image/jpeg', 'image/png')),
  data bytea not null,
  created_at timestamptz not null default now()
);

-- 비밀번호 재설정 토큰 — 토큰 sha256만 · 30분 · 한 번
create table password_reset_tokens (
  token_hash text primary key,
  account_id text not null references accounts (id) on delete cascade,
  expires_at timestamptz not null,
  used boolean not null default false
);

-- 로그인 실패(검수 7-7) — 이메일(소문자)마다 · 없는 이메일도 같게 센다 · until까지 막힘
create table login_fails (
  email_key text primary key,
  count integer not null,
  until_ms bigint
);

create table banners (
  id text primary key,
  title text not null,
  sub text,
  href text not null,
  -- 노출(어드민 M10 · CC-31) — 사용자 웹 응답에는 칸 없이 거르기만
  visible boolean not null,
  position integer not null
);

create table notices (
  id text primary key,
  title text not null,
  body text not null,
  published_at timestamptz not null,
  pinned boolean not null
);

create table faqs (
  id text primary key,
  category text not null,
  question text not null,
  answer text not null,
  position integer not null
);

create table inquiries (
  id text primary key,
  account_id text not null references accounts (id),
  subject text not null,
  body text not null,
  product_id text,
  order_id text,
  created_at timestamptz not null,
  answer text,
  answered_at timestamptz,
  answer_edited_at timestamptz
);
create index inquiries_account on inquiries (account_id, created_at desc, id desc);

create sequence account_seq;
create sequence upload_seq;
create sequence inquiry_seq;

-- 검토 도구(계약 밖 — 사용자 웹 목 POST /api/review/page-size와 같은 동작 · 검토 모드에서만): 목록 응답의 쪽 크기 상한
alter table review_clock add column page_size_cap integer check (page_size_cap >= 1);
