-- 계약 1.11.0 가 — 같은 품목으로 다시 요청(변경안 1절). 새 견적이 원래 견적을 가리킨다.
-- 「견적 하나에서 다시 요청은 한 번」은 DB가 지킨다(절대 규칙 6 — 부분 고유 색인 · 동시 두 건이면 하나만 들어간다)
alter table quotes add column previous_quote_id text references quotes (id);
create unique index quotes_one_requote on quotes (previous_quote_id) where previous_quote_id is not null;
