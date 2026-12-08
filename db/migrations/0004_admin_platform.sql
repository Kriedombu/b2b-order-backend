-- W5 A4a — 어드민 플랫폼(관리자 계정 · 세션 · 로그인 시도 · 감사 기록). 계약 /admin/session · me · staff · audit
-- 거래처 세션(sessions · 쿠키 session)과 따로다 — 쿠키 admin_session(거래처 쿠키로 어드민 연산 401 · 검수 7-6)

create table admins (
  id text primary key,
  name text not null check (char_length(name) between 1 and 40),
  email text not null,
  role text not null check (role in ('super_admin', 'operator')),
  status text not null check (status in ('active', 'invited', 'disabled')),
  last_login_at timestamptz,
  created_at timestamptz not null,
  -- scrypt(src/password.ts) — 없으면 로그인할 수 없다(초대만 하고 첫 비밀번호를 아직 안 정함)
  password_hash text,
  -- 견본 계정(시드) — 검토 모드에서만 로그인된다(어드민 목 lib/mock/session.ts 「견본 계정은 검토 모드에서만」)
  sample boolean not null default false
);
-- 같은 이메일 하나(비활성 계정 포함 — 계약 adminInviteStaff 409 EMAIL_TAKEN)
create unique index admins_email_one on admins (lower(email));
create sequence admin_seq;

-- 어드민 세션 — 쿠키 값의 sha256만 · 시험 리셋에도 남는다(어드민 목과 같게 — 검토하던 사람이 쫓겨나지 않게)
create table admin_sessions (
  token_hash text primary key,
  admin_id text not null,
  expires_at timestamptz not null
);

-- 로그인 시도 — 아이디(이메일 소문자)마다 · 5번이면 5분 잠금
create table admin_login_attempts (
  email text primary key,
  fails integer not null,
  locked_until_ms bigint not null default 0
);

-- 감사 기록(M14 — 읽기만 · 고치기 · 지우기 없음). id는 L-000001 꼴(n)
create table audit_log (
  n integer primary key,
  at timestamptz not null,
  actor_email text not null,
  actor_name text not null,
  action text not null,
  target_type text,
  target_id text,
  target_label text,
  summary text not null
);
create index audit_log_at on audit_log (at desc, n desc);
create index audit_log_actor on audit_log (actor_email, at desc, n desc);
create sequence audit_seq;
