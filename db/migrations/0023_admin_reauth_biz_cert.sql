-- 계약 1.11.0 사 — 어드민 비밀번호 다시 확인 10분 창(내려받기에서 비밀번호가 맞으면 · 세션이 지워지면 함께 사라짐 — 0014 거래처 세션과 같은 꼴)
alter table admin_sessions add column reauth_until_ms bigint;

-- 계약 1.11.0 아 — 사업자등록증 교체: 파일 하나는 한 계정만 쓴다(전에는 앱 검사 uploadOf뿐 — 절대 규칙 6)
-- 이미 같은 파일을 두 계정이 쓰는 줄이 있다(업로드 id가 차례 번호이던 때 — 합본 R20 · 스테이징 실측 up-64 · 2026-11-14 첫 배포에서 색인이 실패).
-- 지우지 않고 나눈다: 파일마다 id가 가장 앞인 계정은 그대로, 나머지 계정은 같은 내용의 사본 파일(<옛 id>~<계정 id>)을 받는다
insert into uploads (id, name, size, content_type, data, created_at)
select d.file_id || '~' || d.account_id, u.name, u.size, u.content_type, u.data, u.created_at
from (
  select id as account_id, biz_cert_file_id as file_id,
    row_number() over (partition by biz_cert_file_id order by id) as n
  from accounts where biz_cert_file_id is not null
) d
join uploads u on u.id = d.file_id
where d.n > 1;

update accounts a set biz_cert_file_id = a.biz_cert_file_id || '~' || a.id
from (
  select id, row_number() over (partition by biz_cert_file_id order by id) as n
  from accounts where biz_cert_file_id is not null
) d
where d.id = a.id and d.n > 1;

create unique index accounts_one_biz_cert on accounts (biz_cert_file_id) where biz_cert_file_id is not null;
