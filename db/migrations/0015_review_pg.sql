-- 결제 대행사 흉내(시험 약속 testSetPg · 계약 1.9.0 — 검토 모드에서만 읽는다) — true면 거래처 바로 취소(카드 입금 대기)의 결제 대행사 조회가 답하지 않는 것처럼(502 PG_UNAVAILABLE).
-- 시험 시계와 같은 한 줄 표에 둔다(프로세스 변수면 검토 서버 인스턴스가 둘일 때 어긋난다) · testReset(시드)이 끈다
alter table review_clock add column pg_down boolean not null default false;
