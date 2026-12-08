-- W6 후속 H-2 · 계약 1.3.0 — 관리자 초대 수락(초대 링크 72시간)
-- 토큰은 메일 본문에만 — 표에는 sha256 해시만. 한 번만(used_at) · 계정마다 살아 있는(안 쓴) 링크는 하나(부분 고유 색인 — 같은 순간 둘이면 하나만)
-- 다시 보내기 · 비활성화하면 그 계정의 줄을 지운다(옛 링크는 TOKEN_EXPIRED). 관리자를 지우면(시험 약속 리셋) 함께 지운다
create table admin_invites (
  token_hash text primary key,
  admin_id text not null references admins (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz
);
create unique index admin_invites_one_live on admin_invites (admin_id) where used_at is null;

-- 받는 쪽 — 거래처(shop · 시험 약속 testListMails)와 관리자(admin · adminTestListMails)를 가른다(관리자 초대 메일이 거래처 메일 목록에 섞이지 않게)
alter table mail_outbox
  add column audience text not null default 'shop' check (audience in ('shop', 'admin'));
