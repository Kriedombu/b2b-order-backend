-- 메일 발송(W7 D3 마 — Apps Script 웹 앱 · src/shop/mail.ts) — mail_outbox 줄마다 보낸 상태 · 시도 수 · 다음 시도 · 마지막 오류 이름 · 보낸 때
-- pending: 보낼 것 · sent: 보냄 · failed: 그만둠(시도 상한 · 받지 않는 요청) · skipped: 발송 수단이 생기기 전에 쌓인 줄(보내지 않는다)
-- 보내거나 그만두면 본문의 링크 토큰을 가린다(R-05 — 표에 쓸 수 있는 토큰이 남지 않게). last_error에는 오류 이름만(받는 주소 · 본문 없음)
alter table mail_outbox
  add column status text not null default 'skipped'
    check (status in ('pending', 'sent', 'failed', 'skipped')),
  add column attempts integer not null default 0,
  add column next_try_at timestamptz not null default now(),
  add column last_error text,
  add column delivered_at timestamptz;

-- 이미 있던 줄은 skipped(위 기본값) · 앞으로 쌓이는 줄은 pending
alter table mail_outbox alter column status set default 'pending';

create index mail_outbox_due on mail_outbox (next_try_at) where status = 'pending';
