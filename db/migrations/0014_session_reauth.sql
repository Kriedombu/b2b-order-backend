-- 비밀번호 다시 확인(계약 1.9.0 · 손 시험 ⑤) — 이 세션의 「최근 확인」이 끝나는 때(ms · 시계는 nowMs — 검토 모드는 시험 시계). null = 확인 안 함
-- 세션 줄에 붙인다 — 로그아웃 · 재설정 · 탈퇴로 세션 줄이 지워지면 확인도 함께 사라진다(따로 지울 곳 없음)
alter table sessions add column reauth_until_ms bigint;
