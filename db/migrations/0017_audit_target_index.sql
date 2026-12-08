-- 감사 기록 대상 찾기(계약 1.10.0 · 합본 R29 — adminListAudit target 「종류:id」 정확히)
create index audit_log_target on audit_log (target_type, target_id, at desc, n desc);
