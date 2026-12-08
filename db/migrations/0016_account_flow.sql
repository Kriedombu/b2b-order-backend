-- 계약 1.10.0 계정(변경안 3절) — 정지(요청서 8-① · 합본 N11) · 처음 신청 시각(F가-21 — 다시 신청해도 남음) · 우편번호(정책 ⑪ · 처음-06) ·
-- 탈퇴 계정의 이메일로 다시 가입(결정 ⑨ — 이메일 하나 규칙은 탈퇴가 아닌 계정끼리 · 사업자번호와 같은 꼴)
alter table accounts drop constraint accounts_status_check;
alter table accounts add constraint accounts_status_check
  check (status in ('pending', 'rejected', 'approved', 'withdrawn', 'suspended'));
alter table accounts
  add column suspend_reason text,
  add column suspended_at timestamptz,
  add column first_applied_at timestamptz,
  add column zip text check (zip ~ '^[0-9]{5}$');
update accounts set first_applied_at = applied_at;
drop index accounts_email_one;
create unique index accounts_email_one on accounts (lower(email)) where status <> 'withdrawn';
