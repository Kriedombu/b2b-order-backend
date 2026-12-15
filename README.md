# b2b-order-backend

포장재 도매 회사(가상 회사 「대런패키징」)의 주문 · 견적 쇼핑몰 **API 서버**입니다. 거래처 가입 승인, 거래처별 가격, 견적 회신, 주문, 무통장 입금과 카드 결제, 출고, 환불, CSV 올리기, 통계를 다룹니다. 두 웹이 따르는 **API 계약의 원본**을 이 레포가 갖습니다.

**데모** 화면은 [사용자 웹](https://b2b-demo-web.vercel.app)과 [어드민](https://b2b-demo-admin.vercel.app)에서 봅니다 · **API 문서** [`docs/operations/api.html`](docs/operations/api.html)

## 이 레포가 보여 주는 것

- **동시 요청에도 깨지지 않는 데이터** — 재고는 행 잠금과 `stock_qty >= 0` 제약으로 지킵니다. 「견적 하나에 주문 하나」 같은 규칙은 부분 고유 색인 여덟 개로 DB가 막습니다. 동시 주문 열 번 · 입금 확인 동시 두 번 같은 테스트가 이를 확인합니다.
- **같은 요청을 두 번 받아도 한 번만** — 멱등 키를 명령과 같은 트랜잭션에 기록해, 같은 키의 재요청에는 글자까지 같은 응답을 돌려주고 본문이 다르면 422로 거절합니다.
- **계약이 하나** — OpenAPI 3.1 계약(경로 128 · 연산 156)의 원본이 여기 있고, 두 웹은 바이트 사본을 씁니다.
- **운영해 본 기록** — 매일 백업과 복구 실연 기록 네 건, 성능 실측(모바일은 목표 미달이라고 그대로 적음), 만들지 않은 것의 목록이 문서에 있습니다.

마이그레이션 24개 · 테이블 35개 · 테스트 75파일 386케이스 · PostgreSQL 18과 17에서 CI.

```mermaid
flowchart LR
  dealer([거래처]) --> web[b2b-order-web<br/>사용자 웹 · Next.js]
  staff([담당자]) --> admin[b2b-order-admin<br/>어드민 웹 · Next.js]
  web -- "같은 출처 /api → proxy" --> api[b2b-order-backend<br/>Hono API]
  admin -- "같은 출처 /api → proxy" --> api
  api --> db[(PostgreSQL)]
  contract{{contract/openapi.yaml<br/>계약 원본 1.14.0 · 연산 156}}
  api --- contract
  contract -. "바이트 사본 · 검사" .-> web
  contract -. "바이트 사본 · 검사" .-> admin
  style api stroke-width:4px
```

포트폴리오용 프로젝트이고 회사 · 거래처 · 상품은 모두 지어낸 것입니다. 세 레포의 관계 · 설계 사례는 [프로젝트 소개](https://github.com/Kriedombu/b2b-order)에 있습니다.

## 무결성과 동시성

지켜야 할 규칙은 DB가 지킵니다. 앱이 값을 읽어 검사한 뒤 쓰는 것만으로는 동시에 온 두 요청이 둘 다 검사를 지나갈 수 있어서입니다. 앱의 검사는 알맞은 거절 코드를 고르기 위한 것이고, 마지막 방어는 제약 · 색인 · 행 잠금입니다([ADR 0001](docs/adr/0001-concurrency-guarded-by-database.md) · [ADR 0002](docs/adr/0002-idempotency-key-in-command-transaction.md)).

아래 테스트는 모두 실제 PostgreSQL에 요청을 동시에 보냅니다.

| 무엇을 지키나                                   | 어떻게                                                                                                                                                                  | 어느 파일                                                                                 | 어느 테스트                                                                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 재고는 음수가 되지 않는다                       | 주문 제출 트랜잭션이 계정 줄과 상품 줄을 잠그고(상품은 id 순 — 교착을 피함) 재고를 다시 읽어 판정합니다. 마지막 방어는 `check (stock_qty >= 0)`입니다                   | `src/shop/orders.ts` · `src/shop/data.ts`(`loadProducts`) · `db/migrations/0001_shop.sql` | `test/orders.test.ts` 「동시 주문 열 번」 — 재고 3에 2개짜리 주문 둘을 함께 넣기를 열 번 되풀이해 201 하나 · 409 `OUT_OF_STOCK` 하나        |
| 같은 키로 두 번 보내도 명령은 한 번             | 멱등 키 줄(`idempotency_keys` · 기본 키 `(scope, key)`)을 먼저 넣고 같은 트랜잭션에서 명령을 돌린 뒤 응답을 그 줄에 적습니다. 둘째 요청은 첫째가 끝날 때까지 기다립니다 | `src/idempotency.ts` · `db/migrations/0001_shop.sql`                                      | `test/orders.test.ts` 「같은 키로 동시에 두 번」(주문 하나 · 두 응답이 글자까지 같음) · 「같은 키 · 같은 본문 … 같은 키 · 다른 본문 → 422」 |
| 한 계정이 다른 키로 동시에 주문해도 주문은 하나 | 계정 줄 잠금 — 진 쪽은 비워진 장바구니를 보고 409 `CART_EMPTY`                                                                                                          | `src/shop/orders.ts` · `src/shop/data.ts`(`loadAccount`)                                  | `test/orders.test.ts` 「같은 계정이 다른 키로 동시에 두 번」                                                                                |
| 견적 하나에 주문 하나                           | 견적 줄 잠금 + 부분 고유 색인 `orders_one_per_quote`(취소된 주문은 세지 않음)                                                                                           | `src/shop/orders.ts` · `db/migrations/0019_request_flow.sql`                              | 이 규칙만 따로 보는 동시 테스트는 없습니다                                                                                                  |
| 입금 확인은 한 번만                             | 주문 줄 잠금 — 둘째는 바뀐 상태를 보고 409 `NOT_AWAITING_TRANSFER`                                                                                                      | `src/admin/trade.ts`(`confirmTransfer`) · `src/shop/data.ts`(`loadOrders`)                | `test/admin.test.ts` 「입금 확인 동시 두 번」 — 200 하나 · 409 하나 · 결제 이력 한 줄                                                       |
| 견적 다시 요청은 견적마다 한 번                 | 원래 견적 줄 잠금 + 부분 고유 색인 `quotes_one_requote`                                                                                                                 | `src/shop/quotes.ts`(`requoteQuote`) · `db/migrations/0022_quote_requote.sql`             | `test/w11-requote.test.ts` 「동시에 두 번」 — 201 하나 · 409 하나                                                                           |
| 살아 있는 초대 링크는 계정마다 하나             | 계정 줄 잠금 + 부분 고유 색인 `admin_invites_one_live`                                                                                                                  | `src/admin/platform.ts` · `db/migrations/0007_admin_invites.sql`                          | `test/invite.test.ts` 「다시 보내기 … 같은 순간 두 번(다른 키)이어도 살아 있는 링크는 하나」                                                |
| 초대 링크 수락은 한 번만                        | 링크 줄 잠금 — 둘째는 409 `TOKEN_USED`                                                                                                                                  | `src/admin/platform.ts`                                                                   | `test/invite.test.ts` 「같은 링크로 동시에 두 번」 — 204 하나 · 409 하나                                                                    |
| 상품 사진은 다섯 장까지 · 대표는 하나           | 상품 줄 잠금 + 부분 고유 색인 `product_images_one_cover` · 자리 고유 제약 `product_images_slot`                                                                         | `src/images.ts` · `db/migrations/0008_product_images.sql` · `0009_image_cover.sql`        | `test/images.test.ts` 「동시 올리기」 · 「동시 고치기」 · 「동시 대표 바꾸기」                                                              |
| 거래처 가격은 본 판 그대로일 때만 저장          | 거래처 줄을 잠그고 판 번호를 비교합니다 — 같은 판을 본 두 저장 가운데 둘째는 409                                                                                        | `src/admin/dealers.ts`                                                                    | `test/pricing-version.test.ts` 「동시 — 같은 판을 본 두 저장이 함께 와도 하나만 200」                                                       |
| 주기 작업은 여럿이 떠도 한 번에 하나            | 트랜잭션 권고 잠금(`pg_try_advisory_xact_lock` — 못 잡으면 이번 차례를 건너뜀) 뒤 주문 줄 잠금                                                                          | `src/shop/jobs.ts`                                                                        | `test/jobs.test.ts` 「둘이 겹쳐 돌아도 한 번만」 · 「작업과 입금 확인이 겹치면 하나만」                                                     |

마이그레이션 24개에 CHECK 제약 절이 54번 나옵니다. 그 가운데 3개는 앞의 제약을 지우고 다시 만든 것이라 지금 스키마의 CHECK 제약은 51개입니다. 부분 고유 색인은 여덟 개입니다(`orders_one_per_quote` · `accounts_bizno_one` · `accounts_email_one` · `admin_invites_one_live` · `product_images_one_cover` · `order_claims_one_open` · `quotes_one_requote` · `accounts_one_biz_cert`).

## API 계약

모노레포가 아니라 형제 폴더 세 레포입니다. 레포 사이의 경계는 **API 계약 파일 하나**(`contract/openapi.yaml` — OpenAPI 3.1 · 1.14.0 · 경로 128 · 연산 156)입니다.

- 두 프론트는 계약을 바이트 그대로 복사해 쓰고, 각 레포의 검사가 원본과 같은지 봅니다([ADR 0005](docs/adr/0005-single-openapi-contract.md)).
- 반대로 시드(`db/seed/data.json`) · 견본 그림(`db/seed/images/`) · 거절 문구(`src/messages.ts`)는 사용자 웹이 원본이고 이 레포가 사본입니다 — `pnpm check:copies`가 형제 폴더 `../b2b-order-web`(또는 `WEB_ORIGIN`)과 비교합니다. 형제 폴더가 없으면 건너뛴다고 쓰고 지나갑니다.
- 계약에서 만든 API 문서는 [`docs/operations/api.html`](docs/operations/api.html)입니다.

## 운영

### 백업 · 복구 실연

하루 한 번 `pnpm db:backup`으로 덤프를 뜨고, `pnpm db:restore-drill <덤프>`가 빈 임시 DB에 복원해 테이블마다 행 수를 대조하고 걸린 시간을 적습니다. 실연 기록은 네 건입니다([`docs/운영-백업.md`](docs/운영-백업.md)).

| 날짜       | 어디서                                        | 결과                                                                                      |
| ---------- | --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 2026-11-06 | 스테이징(Cloud Run Job)                       | 테이블 33개 행 수 같음 · 복원 · 대조 1.3초                                                |
| 2026-11-06 | 운영(Cloud Run Job)                           | 테이블 33개 행 수 같음 · 복원 · 대조 1.05초                                               |
| 2026-11-20 | 데모 DB(Supabase) 덤프 → 로컬 PostgreSQL 18.6 | **복원 실패** — `unrecognized parameter "pg_attver"` · 대조하지 못함                      |
| 2026-11-20 | 같은 덤프 · 그 옵션 줄 299개를 빼고 복원      | 테이블 36개 행 수 같음 · 복원 · 대조 1.64초(`RESTORE_DROP_ATTOPTION=pg_attver`를 더한 뒤) |

걸린 시간은 견본 데이터 크기(덤프 72–110KB)에서 잰 값입니다.

### 데모 구성

- **데모(무료)** — 백엔드는 Vercel 함수(`api/index.ts`) · DB는 Supabase(트랜잭션 풀러) · 사진은 Supabase Storage · 매시 정각 데이터 되돌림은 Cloudflare Cron Worker(`deploy/demo/worker/`)입니다. 데모 모드(`DEMO_MODE=1`)는 체험 계정만 열고 다음 방문자를 막을 수 있는 동작을 403으로 막습니다. 실행기는 `deploy/demo/*.sh`(계정 · 팀 · 프로젝트 값은 환경 변수)입니다 — [`docs/데모-배포.md`](docs/데모-배포.md).

### 배포

- **운영(GCP)** — Cloud Run(백엔드 · 두 프론트) · Cloud SQL PostgreSQL · Cloud Storage(사진 · 덤프) · Secret Manager · Cloud Scheduler · 가동 검사 알림. 스테이징 · 운영 두 환경을 `deploy/10-base.sh` → `99-teardown.sh` 번호 순 스크립트로 만듭니다(다시 돌려도 같은 결과). 순서와 사람이 할 일은 [`deploy/README.md`](deploy/README.md) · [`docs/operations/배포.md`](docs/operations/배포.md), 운영은 [`docs/operations/운영.md`](docs/operations/운영.md)에 있습니다.

### 성능 실측

2026-11-06에 배포본에서 잰 값입니다([`docs/operations/성능.md`](docs/operations/성능.md)).

| 항목                                            | 목표       | 잰 값                                                                                                           |
| ----------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------- |
| 화면이 뜨는 시간(LCP) — 데스크톱                | 2.5초 이하 | 0.5–0.9초                                                                                                       |
| 같은 기준 — 모바일 기본 측정(느린 4G를 흉내 냄) | 2.5초 이하 | **미달** — 3.8–5.8초                                                                                            |
| 화면 흔들림(CLS)                                | 0.1 이하   | 잰 네 화면 모두 0                                                                                               |
| 눌렀을 때 반응(INP)                             | 200ms 이하 | 잰 값이 없습니다                                                                                                |
| API — 서비스가 깨어 있을 때                     | 1초 이하   | 잰 요청 모두 0.6초 이하                                                                                         |
| 한동안 쓰지 않은 뒤 첫 요청                     | 2초 이하   | **서버가 잠들면 미달** — 첫 화면 웹 5.8–7.5초 · 어드민 2.0–4.6초. 5분마다 상태 확인을 보내 잠들지 않게 막습니다 |

실제 LTE 회선에서는 아직 재지 않았고, 모바일 미달을 어떻게 볼지도 아직 판단하지 않았습니다.

### 만들지 않은 것

범위를 정해 두고 만들지 않은 것을 이름과 「대신 어떻게 하는지」로 적어 두었습니다 — ERP · 택배사 연동, 가상계좌 · 자동 입금 확인, 후불 · 외상 한도, 전자세금계산서 발행, 품목 일부 취소 · 교환, 라이브 결제 등입니다([`docs/operations/범위-밖.md`](docs/operations/범위-밖.md)). 같은 문서 끝에는 요구사항에 있는데 아직 없는 결과물(어드민 운영 매뉴얼)도 적혀 있습니다.

## 스택

Node가 TypeScript를 빌드 없이 바로 실행하는 Hono 서버 + PostgreSQL 18입니다. 결제는 무통장 입금과 카드(토스페이먼츠 테스트 키)입니다.

| 층           | 선택                                                                                           | 메모                                                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 실행         | Node **24.18 이상 25 미만**(engines) · pnpm **11.24.0**(packageManager) · TypeScript **5.9.3** | `.ts`를 빌드 없이 바로(타입 제거 — Node 24.12부터 안정). `tsc`는 검사만. TS 7.x는 typescript-eslint 8.71.1이 받지 않습니다(peer `typescript <6.1.0`) |
| HTTP         | **Hono 4.13.16** + @hono/node-server 2.1.6                                                     | 웹 표준 Request · Response · 테스트는 `app.request` · 쿠키는 `hono/cookie`                                                                           |
| DB           | **PostgreSQL 18.6**(Docker 공식 이미지 · `compose.yaml`) · **postgres.js 3.4.9**               | 태그 템플릿 질의(값은 매개변수) · `sql.begin` 트랜잭션(던지면 ROLLBACK). 트랜잭션 풀러(PgBouncer 트랜잭션 모드)를 쓰는 배포처면 `prepare: false`     |
| 마이그레이션 | 자체 실행기 `db/migrate.ts`                                                                    | SQL 파일 · 한 트랜잭션 · `schema_migrations` · 권고 잠금 — 새 도구 없음([ADR 0004](docs/adr/0004-own-migration-runner.md))                           |
| 테스트       | Node 내장 `node:test` · `node:assert`                                                          | 파일 하나씩(DB를 같이 씁니다) · 테스트 DB `app_test`                                                                                                 |
| 린트 · 서식  | **ESLint 9.39.5** + typescript-eslint 8.71.1 · Prettier 3.9.9                                  | 두 프론트와 같은 판 · 같은 서식. 타입 규칙: 기다리지 않은 Promise 등                                                                                 |
| 검색         | es-hangul 2.4.0                                                                                | 한글 자모 풀기(`disassemble`) — 찾기 비교는 `src/search.ts` 한 곳                                                                                    |
| 오류 추적    | @sentry/node 11.6.0                                                                            | `SENTRY_DSN`이 있을 때만 · 모으는 데이터 끔(오류 이름 · 메시지 · 스택만)                                                                             |
| 설정         | 환경 변수 · `.env`(Node `--env-file-if-exists`)                                                | dotenv 없음. 없거나 틀리면 시작할 때 멈춥니다(`src/config.ts`)                                                                                       |
| 로컬 도구    | Docker(compose v2 이상)                                                                        | 로컬 DB 컨테이너 · 백업 도구(`pg_dump`가 없으면 같은 판 이미지로)                                                                                    |

## 실행

Node 24.18 이상 25 미만 · pnpm 11.24.0 · Docker가 필요합니다.

```bash
cp .env.example .env     # 값 설명은 .env.example 주석
pnpm install
pnpm db:up               # 로컬 DB 컨테이너(건강해질 때까지 기다림)
pnpm db:migrate
pnpm db:seed             # 견본 데이터
pnpm dev                 # 개발 서버(파일이 바뀌면 다시 시작)
```

- 테스트: `pnpm test`(테스트 DB — `TEST_DATABASE_URL`).
- 판정 표 · 검토 빌드와 붙일 때는 `REVIEW_MODE=1`(테스트 약속 `/api/review/*`가 열립니다 — 배포 형태에서는 시작에서 막습니다).
- 끝: `pnpm db:down`.

## 명령

| 명령                                                | 하는 일                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pnpm dev` · `pnpm start`                           | 개발 서버 · 서버(`.env`의 HOST · PORT)                                                     |
| `pnpm db:up` · `db:down`                            | 로컬 DB 컨테이너 켜기(건강해질 때까지 기다림) · 끄기                                       |
| `pnpm db:migrate` · `db:seed`                       | 마이그레이션 · 시드(`DATABASE_URL`)                                                        |
| `pnpm test`                                         | 테스트(테스트 DB — `TEST_DATABASE_URL`)                                                    |
| `pnpm db:backup [경로]` · `db:restore-drill <덤프>` | 백업(덤프 파일) · 복구 실연(임시 DB에 복원 → 행 수 대조 → 걸린 시간) — `docs/운영-백업.md` |
| `pnpm typecheck`                                    | 타입 검사(`tsc` — 파일을 만들지 않고 검사만)                                               |
| `pnpm lint`                                         | 린트(`eslint .`)                                                                           |
| `pnpm format` · `format:check`                      | 서식 맞추기(`prettier --write .`) · 서식 검사(`prettier --check .`)                        |
| `pnpm gate:fast`                                    | 타입(`tsc`) · 린트 · 서식 검사 — 커밋 전에                                                 |
| `pnpm check:residue`                                | 선언한 의존성 · 개발 의존성이 모두 쓰이는가                                                |
| `pnpm check:copies`                                 | 시드 · 견본 그림 · 거절 문구가 사용자 웹 원본과 같은가(형제 레포가 없으면 건너뜀)          |
| `pnpm check:health`                                 | 실제 빈 포트로 서버를 띄워 `/health` 확인                                                  |
| `pnpm gate`                                         | 전부: gate:fast → 잔재 → 사본 → DB 띄우기 → 마이그레이션 → 테스트 → 상태 확인              |

## 검증

### CI가 푸시마다 돌리는 것

`.github/workflows/gate.yml`이 push · PR · 매주 월요일 09:00(한국 시간)에 잡 둘을 돌립니다. DB는 서비스 컨테이너이고 Node는 24.18.0입니다. 실행 결과는 이 레포의 Actions 탭에 있습니다.

| 잡          | DB               | 단계(순서대로)                                                                                                                                                                                                                          |
| ----------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate`      | PostgreSQL 18.6  | `pnpm install --frozen-lockfile` → `pnpm gate:fast`(타입 · 린트 · 서식) → `pnpm check:residue` → `pnpm check:copies` → 테스트 DB 만들기 → `pnpm db:migrate` → `pnpm test` → `pnpm check:health` → `pnpm audit --prod`(운영 의존성 감사) |
| `test-pg17` | PostgreSQL 17.11 | `pnpm install --frozen-lockfile` → 테스트 DB 만들기 → `pnpm db:migrate` → `pnpm test`                                                                                                                                                   |

- `test-pg17`은 데모 DB(Supabase — PostgreSQL 17)와 같은 주 판에서 마이그레이션과 테스트만 한 번 더 돌립니다.
- CI 러너에는 형제 레포(사용자 웹)가 없어 `pnpm check:copies`는 건너뛴다고 쓰고 지나갑니다.

### 로컬에서만 도는 것

- **사본 대조** — `pnpm check:copies`가 시드 · 견본 그림 · 거절 문구를 사용자 웹 원본과 실제로 비교하는 것은 형제 폴더가 있는 로컬에서뿐입니다.
- **로컬 게이트** — `pnpm gate`는 CI의 `gate` 잡과 같은 순서이되 DB를 docker compose로 띄웁니다(`pnpm db:up`). 운영 의존성 감사(`pnpm audit --prod`)는 `pnpm gate`에 없고 CI에만 있습니다.
- **복구 실연** — 배포된 DB의 덤프를 복원해 보는 실연(`pnpm db:restore-drill <덤프>`)은 CI에 없고 사람이 돌립니다. 기록은 [`docs/운영-백업.md`](docs/운영-백업.md)에 있습니다.

### 검사 명령과 도는 곳

| 명령                 | 무엇을 검사하나                             | CI `gate` | CI `test-pg17` | 로컬 `pnpm gate` |
| -------------------- | ------------------------------------------- | --------- | -------------- | ---------------- |
| `pnpm typecheck`     | 타입(`tsc`)                                 | 돎        | —              | 돎               |
| `pnpm lint`          | 린트(`eslint .`)                            | 돎        | —              | 돎               |
| `pnpm format:check`  | 서식(`prettier --check .`)                  | 돎        | —              | 돎               |
| `pnpm check:residue` | 선언한 의존성이 모두 쓰이는가               | 돎        | —              | 돎               |
| `pnpm check:copies`  | 사용자 웹 원본과 사본이 같은가              | 건너뜀    | —              | 돎               |
| `pnpm db:migrate`    | 마이그레이션 24개가 빈 DB에 차례로 적용되나 | 돎        | 돎             | 돎               |
| `pnpm test`          | 테스트 75파일(테스트 DB)                    | 돎        | 돎             | 돎               |
| `pnpm check:health`  | 서버를 띄워 `/health` 확인                  | 돎        | —              | 돎               |
| `pnpm audit --prod`  | 운영 의존성의 알려진 취약점                 | 돎        | —              | —                |

`pnpm typecheck` · `pnpm lint` · `pnpm format:check`는 `pnpm gate:fast` 한 줄로 묶여 돕니다.

## 구조

<details>
<summary>폴더와 파일</summary>

```
src/config.ts          설정(환경 변수 — 없거나 틀리면 시작할 때 멈춤 · HOST=0.0.0.0 · ::이면 배포 형태 가드 — 로컬 DB 계정 금지 · INTERNAL_SECRET 필수 · REVIEW_MODE 검토 모드)
src/db.ts              DB 연결 묶음(postgres.js) — 프로세스에 하나
src/app.ts             HTTP 앱(Hono) — 직접 주소 막기 · GET /health(계약 밖 · 운영용) · /api 계약 연산 · /jobs/* 예약 작업 · 처리하지 못한 오류는 ERROR 한 줄 + 500
src/api.ts             거래처 쪽 계약 연산 라우트 · 보는 사람(세션 → 계정) · 테스트 약속은 검토 모드에서만
src/shop/              거래 — rules.ts(가격 · 합계 · 알림 · 할 수 있는 것 — 순수 함수) · data.ts(DB 줄 → 도메인 · 잠금) · products · cart · quotes · orders · account · support · mail · jobs · review(테스트 약속)
src/admin/             어드민 연산 — platform(관리자 · 세션 · 초대) · dealers · catalog · images · trade · content · settings · excel · imports · overview(대시보드 · 통계)
src/reply.ts           응답 한 벌(상태 + 본문) → JSON · problem+json(/problems/<slug>)
src/messages.ts        거절 문구 — 사용자 웹 lib/api/messages.ts의 사본(pnpm check:copies)
src/contract-types.ts  계약 enum 목록(순서 = 우선순위 — test/contract-types.test.ts가 계약과 맞춤) · 타입
src/idempotency.ts     재전송 기록(Idempotency-Key — 명령과 한 트랜잭션 · ADR 0002)
src/session.ts         세션(토큰 해시 · 쿠키 · Secure 판단) · src/password.ts 비밀번호(scrypt) · src/clock.ts 「지금」(테스트 시계) · 한국 날짜
src/pg.ts              결제 대행(토스페이먼츠) — 승인 · 조회 · 취소
src/images.ts          상품 사진(불변 키 · 순서 · 삭제 큐 — ADR 0006) · src/storage.ts 저장소(로컬 fs · GCS · Supabase Storage)
src/mail-copy.ts       메일 제목 · 본문 한 곳(제목 머리 「[대런패키징]」)
src/search.ts          찾기 비교(빈칸 · 하이픈 무시 · 한글 자모 부분 비교) · 검색 칸 고르기
src/seed.ts            시드(db/seed/data.json → DB · 시각은 넣는 때부터 며칠) — pnpm db:seed · 테스트 약속 리셋
src/demo.ts            데모 모드(DEMO_MODE=1) — 체험 계정 · 막기 판정 · src/demo-reset.ts 정각 되돌림(POST /jobs/demo-reset)
src/server.ts          서버 시작 · 종료(start · stop — 게이트도 쓴다)
src/sentry.ts          오류 추적 · src/log.ts 운영 로그 한 줄(등급 있는 JSON)
api/index.ts           Vercel 함수 진입(데모 — vercel.json · docs/데모-배포.md)
contract/openapi.yaml  API 계약 원본(두 프론트는 바이트 사본 · 서식기 제외)
db/migrate.ts          마이그레이션 실행기 · db/migrations/NNNN_이름.sql
db/seed/               시드 = 사용자 웹 목 데이터의 바이트 사본(서식기 제외) · 견본 그림
db/init/               컨테이너를 처음 띄울 때 한 번 — 테스트 DB(app_test)
db/pooler/             트랜잭션 풀러 실측용 PgBouncer 설정(compose profile pooler — 기본으로 뜨지 않음)
compose.yaml           로컬 PostgreSQL 18 — 호스트 포트 DB_PORT · 프로젝트 이름 b2b-order-backend
test/                  테스트(node:test) — helpers.ts(useTestDb) · shop-helpers.ts(검토 모드 · 테스트 로그인) · *.test.ts
scripts/               게이트 — check-health · check-residue(의존성 사용) · check-copies(사본) · 운영 — db-backup · db-restore-drill · image-sweep · ops · check-supabase-exposure
deploy/                운영 배포(GCP Cloud Run · Cloud SQL — deploy/README.md) · deploy/demo/ 무료 데모(Vercel · Supabase · Cloudflare Worker)
.github/workflows/gate.yml CI — push · PR · 매주(서비스 컨테이너 PostgreSQL)
docs/                  ADR(docs/adr/) · 운영 문서(docs/operations/) · 백업 · 데모 · 이미지 설계 · 결제 대행 선택지
```

</details>

## 코드 규칙

1. **Node가 `.ts`를 바로 실행합니다 — 지울 수 있는 문법만.** enum · 런타임 코드가 있는 namespace · 매개변수 속성 · 데코레이터 · import 별칭은 쓰지 않습니다(`tsc`의 `erasableSyntaxOnly`가 막습니다). 상대 import는 `.ts` 확장자까지 씁니다([ADR 0003](docs/adr/0003-run-typescript-without-build.md)).
2. **동시성은 DB가 지킵니다.** 「같은 대상에 하나만」 · 「한도」 같은 불변식은 제약(고유 · 부분 고유 색인)이나 행 잠금(`SELECT … FOR UPDATE`)으로 막습니다 — 앱이 읽고 검사한 뒤 쓰는 것만으로 막지 않습니다([ADR 0001](docs/adr/0001-concurrency-guarded-by-database.md)).
3. **테스트는 테스트 DB에서.** 테스트 파일은 `useTestDb()`(`test/helpers.ts`)로 앱 · DB를 받습니다 — `src/db.ts` · `app.ts` · `server.ts`를 정적으로 import하면 린트가 막습니다.

## 핵심 결정(ADR)

| ADR                                                             | 결정                                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [0001](docs/adr/0001-concurrency-guarded-by-database.md)        | 동시성은 DB가 지킨다 — 행 잠금 · 고유/부분 고유 색인 · 제약                            |
| [0002](docs/adr/0002-idempotency-key-in-command-transaction.md) | 멱등 키(Idempotency-Key) 기록을 명령과 한 트랜잭션에                                   |
| [0003](docs/adr/0003-run-typescript-without-build.md)           | 빌드 없이 Node가 `.ts` 실행 · 지울 수 있는 TS 문법만                                   |
| [0004](docs/adr/0004-own-migration-runner.md)                   | 자체 마이그레이션 실행기(SQL 파일 · 한 트랜잭션 · `schema_migrations` · 권고 잠금)     |
| [0005](docs/adr/0005-single-openapi-contract.md)                | 계약 원본 하나(OpenAPI) · 프론트는 바이트 사본 + 일치 검사 · enum 순서 = 거절 우선순위 |
| [0006](docs/adr/0006-product-image-lifecycle.md)                | 상품 이미지 — 불변 키 · 순서 목록 전체를 한 트랜잭션에 · 삭제 큐 + 유예 + 크론 정리    |

## 문서

- [`docs/operations/README.md`](docs/operations/README.md) — 운영 문서 목차(배포 · 운영 · 운영 명령 · 성능 · 지원 범위 · 범위 밖 · API 문서 `api.html`)
- [`docs/운영-백업.md`](docs/운영-백업.md) — 매일 백업 · 복구 실연
- [`docs/데모-배포.md`](docs/데모-배포.md) — 무료 데모 구성
- [`docs/이미지-설계안.md`](docs/이미지-설계안.md) — 상품 이미지 설계
- [`docs/PG-선택지.md`](docs/PG-선택지.md) — 결제 대행 선택지

## 라이선스

[MIT](LICENSE)
