# ADR 0004 — 마이그레이션은 자체 실행기로

- 상태: Accepted
- 날짜: 2026-10-25

## 맥락

스키마는 PostgreSQL 18에만 맞추면 되고, 마이그레이션은 손으로 쓴 SQL이다. ORM이나 마이그레이션 도구를 들이면 의존성 · 설정 · 학습 비용이 생기지만, 이 레포에 필요한 것은 「SQL 파일을 이름 순으로 한 번씩 적용하고, 적용한 것을 기억하고, 둘이 동시에 돌지 않게」뿐이다. PostgreSQL은 DDL도 트랜잭션 안에서 실행되므로 실패 시 되돌리기를 DB에 맡길 수 있다.

## 결정

`db/migrate.ts`의 `migrate()` 하나로 적용한다. 새 도구는 없다.

1. `db/migrations/NNNN_이름.sql`(숫자 네 자리 · 소문자 · 숫자 · `_` · `-`)을 이름 순으로 적용한다.
2. 적용한 파일 이름을 `schema_migrations`(`name` 기본 키 · `applied_at`)에 남기고, 이미 있는 이름은 건너뛴다.
3. **아직 적용하지 않은 파일 전부를 한 트랜잭션에서 적용한다**(파일마다 따로가 아니다). 하나라도 실패하면 그 실행에서 적용하려던 것이 모두 되돌려진다.
4. 트랜잭션 첫 문장에서 권고 잠금 `pg_advisory_xact_lock(72001)`을 잡는다 — 둘이 동시에 돌면 줄을 선다. 잠금은 트랜잭션이 끝나면 풀린다.
5. `.sql`인데 이름 꼴이 틀린 파일이 있으면 아무것도 적용하지 않고 이름을 담아 멈춘다(조용히 건너뛰면 그 변경이 영영 빠진다). `.sql`이 아닌 파일은 무시한다.
6. 트랜잭션 안에서 쓸 수 없는 문장(`CREATE INDEX CONCURRENTLY` 등)은 마이그레이션에 넣지 않는다.

## 결과

좋은 점

- 실행기가 60줄이 안 되고(주석 포함 56줄) 의존성은 이미 쓰는 `postgres`(postgres.js)뿐이다.
- 반쯤 적용된 스키마가 없다. 고유 색인을 새로 만드는 마이그레이션이 기존 중복 자료 때문에 실패해도 스키마는 실행 전 상태 그대로이고, 옛 백엔드가 계속 돈다(스테이징 배포에서 `0023`의 `accounts_one_biz_cert`로 실제로 겪었다).
- 시험 · 로컬 · 배포가 같은 함수를 부른다 — 시험 DB는 `test/helpers.ts`의 `useTestDb()`가, 로컬은 `pnpm db:migrate`가, GCP 배포는 마이그레이션 Job(`node db/migrate.ts`)이 부른다.

치르는 값

- 되돌리기(down) 마이그레이션이 없다 — 되돌릴 때는 앞으로 가는 새 마이그레이션을 쓴다.
- 밀린 파일이 많으면 큰 트랜잭션 하나가 된다. 큰 표의 잠금 시간을 줄이는 `CONCURRENTLY` 색인을 쓸 수 없다.
- 이미 적용한 파일을 고쳐도 다시 돌지 않는다 — 적용한 파일은 고치지 않는다.

지키는 장치

- `test/migrate.test.ts` — 새 파일만 이름 순으로 한 번씩(두 번째 실행은 0개) · 이름 꼴이 틀린 `.sql`이 있으면 아무것도 적용하지 않고 멈춤(`.sql`이 아닌 파일은 무시) · 하나라도 실패하면 아무것도 적용되지 않음(한 트랜잭션).
- 권고 잠금의 동시 실행은 시험으로 재지 않았다.

## 근거 코드

- `db/migrate.ts` — `migrate()` · 이름 꼴 `FILE` · `LOCK_KEY = 72_001` · `schema_migrations` 생성 · 한 `sql.begin`
- `db/migrations/` — `0001_shop.sql` ~ `0024_quote_line_snapshot.sql`
- `test/migrate.test.ts` — 위 시험 셋
- `test/helpers.ts` — `useTestDb()`가 시험 DB에 `migrate()`를 부름
- `package.json` — `db:migrate` · `gate`(마이그레이션 뒤 시험)
- `deploy/50-backend.sh` — 마이그레이션 Job이 `node db/migrate.ts` 실행
