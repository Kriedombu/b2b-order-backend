-- 환불 계좌 가림(계약 1.8.0 B09 · 결정 R05) — 이미 환불을 마친 줄(결제 refunded)의 저장한 환불 계좌 번호를 한 번 가린다.
-- 앞으로는 환불 완료와 같은 트랜잭션에서 가린다(src/staff.ts advanceOrder). 가림 꼴은 src/shop/rules.ts maskAccountNumber와 같다:
-- 끝 4자리만 숫자 · 앞 숫자는 * · 하이픈 자리 그대로(111-222222-33333 → ***-******-*3333). 은행 · 예금주는 그대로
create function pg_temp.mask_account(n text) returns text
language plpgsql immutable as $$
declare
  out text := '';
  keep int := 4;
  c text;
begin
  for i in reverse length(n)..1 loop
    c := substr(n, i, 1);
    if c ~ '[0-9]' then
      if keep > 0 then
        keep := keep - 1;
      else
        c := '*';
      end if;
    end if;
    out := c || out;
  end loop;
  return out;
end
$$;

update orders
set claim_refund_account = jsonb_set(
  claim_refund_account,
  '{number}',
  to_jsonb(pg_temp.mask_account(claim_refund_account ->> 'number'))
)
where pay_status = 'refunded'
  and claim_refund_account ? 'number';
