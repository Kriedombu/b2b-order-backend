# b2b-order-backend

가상 회사 **「대런패키징」**의 거래처 전용 B2B 주문 · 견적 쇼핑몰 백엔드다. 거래처는 가입 승인을 받고 등급 · 거래처별 가격으로 주문하거나 견적을 요청하며, 관리자는 가입 승인 · 가격 · 견적 회신 · 주문 · 입금 · 출고 · 환불 · 엑셀(CSV) 올리기 · 통계를 다룬다. 결제는 무통장 입금과 카드(토스페이먼츠 테스트 키)다.

Node가 TypeScript를 빌드 없이 바로 실행하는 Hono 서버 + PostgreSQL 18이다. API 계약(OpenAPI) 원본을 이 레포가 갖는다.

> 포트폴리오용 프로젝트다. 회사 · 거래처 · 상품은 모두 지어낸 것이다.

**데모:** 사용자 웹 https://b2b-demo-web.vercel.app · 관리자 화면 https://b2b-demo-admin.vercel.app

## 레포 셋

모노레포가 아니라 형제 폴더 세 레포다. 레포 사이의 경계는 **API 계약 파일 하나**(`contract/openapi.yaml`)다.

| 레포                                                              | 역할                                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `b2b-order-backend`(이 레포)                                      | API 서버 · DB · 계약 원본 · 배포 스크립트                                       |
| [`b2b-order-web`](https://github.com/Kriedombu/b2b-order-web)     | 거래처가 쓰는 사용자 웹(Next.js) — 계약 사본 · 목 데이터(= 이 레포의 시드 원본) |
| [`b2b-order-admin`](https://github.com/Kriedombu/b2b-order-admin) | 관리자가 쓰는 어드민 웹(Next.js) — 계약 사본                                    |

- 두 프론트는 계약을 바이트 그대로 복사해 쓰고, 각 레포의 검사가 원본과 같은지 본다([ADR 0005](docs/adr/0005-single-openapi-contract.md)).
- 반대로 시드(`db/seed/data.json`) · 견본 그림(`db/seed/images/`) · 거절 문구(`src/messages.ts`)는 사용자 웹이 원본이고 이 레포가 사본이다 — `pnpm check:copies`가 형제 폴더 `../b2b-order-web`(또는 `WEB_ORIGIN`)과 비교한다. 형제 폴더가 없으면 건너뛴다고 쓰고 통과한다.

## 스택

| 층           | 선택                                                                                           | 메모                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 실행         | Node **24.18 이상 25 미만**(engines) · pnpm **11.24.0**(packageManager) · TypeScript **5.9.3** | `.ts`를 빌드 없이 바로(타입 제거 — Node 24.12부터 안정). `tsc`는 검사만. TS 7.x는 typescript-eslint 8.71.1이 받지 않는다(peer `typescript <6.1.0`) |
| HTTP         | **Hono 4.13.16** + @hono/node-server 2.1.6                                                     | 웹 표준 Request · Response · 시험은 `app.request` · 쿠키는 `hono/cookie`                                                                           |
| DB           | **PostgreSQL 18.6**(Docker 공식 이미지 · `compose.yaml`) · **postgres.js 3.4.9**               | 태그 템플릿 질의(값은 매개변수) · `sql.begin` 트랜잭션(던지면 ROLLBACK). 트랜잭션 풀러(PgBouncer 트랜잭션 모드)를 쓰는 배포처면 `prepare: false`   |
| 마이그레이션 | 자체 실행기 `db/migrate.ts`                                                                    | SQL 파일 · 한 트랜잭션 · `schema_migrations` · 권고 잠금 — 새 도구 없음([ADR 0004](docs/adr/0004-own-migration-runner.md))                         |
| 시험         | Node 내장 `node:test` · `node:assert`                                                          | 파일 하나씩(DB를 같이 쓴다) · 시험 DB `app_test`                                                                                                   |
| 린트 · 서식  | **ESLint 9.39.5** + typescript-eslint 8.71.1 · Prettier 3.9.9                                  | 두 프론트와 같은 판 · 같은 서식. 타입 규칙: 기다리지 않은 Promise 등                                                                               |
| 검색         | es-hangul 2.4.0                                                                                | 한글 자모 풀기(`disassemble`) — 찾기 비교는 `src/search.ts` 한 곳                                                                                  |
| 오류 추적    | @sentry/node 11.6.0                                                                            | `SENTRY_DSN`이 있을 때만 · 모으는 데이터 끔(오류 이름 · 메시지 · 스택만)                                                                           |
| 설정         | 환경 변수 · `.env`(Node `--env-file-if-exists`)                                                | dotenv 없음. 없거나 틀리면 시작할 때 멈춘다(`src/config.ts`)                                                                                       |
| 로컬 도구    | Docker(compose v2 이상)                                                                        | 로컬 DB 컨테이너 · 백업 도구(`pg_dump`가 없으면 같은 판 이미지로)                                                                                  |

## 구조

```
src/config.ts          설정(환경 변수 — 없거나 틀리면 시작할 때 멈춤 · HOST=0.0.0.0 · ::이면 배포 형태 가드 — 로컬 DB 계정 금지 · INTERNAL_SECRET 필수 · REVIEW_MODE 검토 모드)
src/db.ts              DB 연결 묶음(postgres.js) — 프로세스에 하나
src/app.ts             HTTP 앱(Hono) — 직접 주소 막기 · GET /health(계약 밖 · 운영용) · /api 계약 연산 · /jobs/* 예약 작업 · 처리하지 못한 오류는 ERROR 한 줄 + 500
src/api.ts             거래처 쪽 계약 연산 라우트 · 보는 사람(세션 → 계정) · 시험 약속은 검토 모드에서만
src/shop/              거래 — rules.ts(가격 · 합계 · 알림 · 할 수 있는 것 — 순수 함수) · data.ts(DB 줄 → 도메인 · 잠금) · products · cart · quotes · orders · account · support · mail · jobs · review(시험 약속)
src/admin/             어드민 연산 — platform(관리자 · 세션 · 초대) · dealers · catalog · images · trade · content · settings · excel · imports · overview(대시보드 · 통계)
src/reply.ts           응답 한 벌(상태 + 본문) → JSON · problem+json(/problems/<slug>)
src/messages.ts        거절 문구 — 사용자 웹 lib/api/messages.ts의 사본(pnpm check:copies)
src/contract-types.ts  계약 enum 목록(순서 = 우선순위 — test/contract-types.test.ts가 계약과 맞춤) · 타입
src/idempotency.ts     재전송 기록(Idempotency-Key — 명령과 한 트랜잭션 · ADR 0002)
src/session.ts         세션(토큰 해시 · 쿠키 · Secure 판단) · src/password.ts 비밀번호(scrypt) · src/clock.ts 「지금」(시험 시계) · 한국 날짜
src/pg.ts              결제 대행(토스페이먼츠) — 승인 · 조회 · 취소
src/images.ts          상품 사진(불변 키 · 순서 · 삭제 큐 — ADR 0006) · src/storage.ts 저장소(로컬 fs · GCS · Supabase Storage)
src/mail-copy.ts       메일 제목 · 본문 한 곳(제목 머리 「[대런패키징]」)
src/search.ts          찾기 비교(빈칸 · 하이픈 무시 · 한글 자모 부분 비교) · 검색 칸 고르기
src/seed.ts            시드(db/seed/data.json → DB · 시각은 넣는 때부터 며칠) — pnpm db:seed · 시험 약속 리셋
src/demo.ts            데모 모드(DEMO_MODE=1) — 체험 계정 · 막기 판정 · src/demo-reset.ts 정각 되돌림(POST /jobs/demo-reset)
src/server.ts          서버 시작 · 종료(start · stop — 게이트도 쓴다)
src/sentry.ts          오류 추적 · src/log.ts 운영 로그 한 줄(등급 있는 JSON)
api/index.ts           Vercel 함수 진입(데모 — vercel.json · docs/데모-배포.md)
contract/openapi.yaml  API 계약 원본(두 프론트는 바이트 사본 · 서식기 제외)
db/migrate.ts          마이그레이션 실행기 · db/migrations/NNNN_이름.sql
db/seed/               시드 = 사용자 웹 목 데이터의 바이트 사본(서식기 제외) · 견본 그림
db/init/               컨테이너를 처음 띄울 때 한 번 — 시험 DB(app_test)
db/pooler/             트랜잭션 풀러 실측용 PgBouncer 설정(compose profile pooler — 기본으로 뜨지 않음)
compose.yaml           로컬 PostgreSQL 18 — 호스트 포트 DB_PORT · 프로젝트 이름 b2b-order-backend
test/                  시험(node:test) — helpers.ts(useTestDb) · shop-helpers.ts(검토 모드 · 시험 로그인) · *.test.ts
scripts/               게이트 — check-health · check-residue(의존성 사용) · check-copies(사본) · 운영 — db-backup · db-restore-drill · image-sweep · ops · check-supabase-exposure
deploy/                운영 배포(GCP Cloud Run · Cloud SQL — deploy/README.md) · deploy/demo/ 무료 데모(Vercel · Supabase · Cloudflare Worker)
.github/workflows/gate.yml CI — push · PR · 매주(서비스 컨테이너 PostgreSQL)
docs/                  ADR(docs/adr/) · 운영 문서(docs/operations/) · 백업 · 데모 · 이미지 설계 · 결제 대행 선택지
```

## 실행

Node 24.18 이상 25 미만 · pnpm 11.24.0 · Docker가 필요하다.

```bash
cp .env.example .env     # 값 설명은 .env.example 주석
pnpm install
pnpm db:up               # 로컬 DB 컨테이너(건강해질 때까지 기다림)
pnpm db:migrate
pnpm db:seed             # 견본 데이터
pnpm dev                 # 개발 서버(파일이 바뀌면 다시 시작)
```

- 시험: `pnpm test`(시험 DB — `TEST_DATABASE_URL`).
- 판정 표 · 검토 빌드와 붙일 때는 `REVIEW_MODE=1`(시험 약속 `/api/review/*`가 열린다 — 배포 형태에서는 시작에서 막는다).
- 끝: `pnpm db:down`.

## 명령

| 명령                                                | 하는 일                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pnpm dev` · `pnpm start`                           | 개발 서버 · 서버(`.env`의 HOST · PORT)                                                     |
| `pnpm db:up` · `db:down`                            | 로컬 DB 컨테이너 켜기(건강해질 때까지 기다림) · 끄기                                       |
| `pnpm db:migrate` · `db:seed`                       | 마이그레이션 · 시드(`DATABASE_URL`)                                                        |
| `pnpm test`                                         | 시험(시험 DB — `TEST_DATABASE_URL`)                                                        |
| `pnpm db:backup [경로]` · `db:restore-drill <덤프>` | 백업(덤프 파일) · 복구 실연(임시 DB에 복원 → 행 수 대조 → 걸린 시간) — `docs/운영-백업.md` |
| `pnpm gate:fast`                                    | 타입(`tsc`) · 린트 · 서식 검사 — 커밋 전에                                                 |
| `pnpm check:residue`                                | 선언한 의존성 · 개발 의존성이 모두 쓰이는가                                                |
| `pnpm check:copies`                                 | 시드 · 견본 그림 · 거절 문구가 사용자 웹 원본과 같은가(형제 레포가 없으면 건너뜀)          |
| `pnpm check:health`                                 | 실제 빈 포트로 서버를 띄워 `/health` 확인                                                  |
| `pnpm gate`                                         | 전부: gate:fast → 잔재 → 사본 → DB 띄우기 → 마이그레이션 → 시험 → 상태 확인                |

## 코드 규칙

1. **Node가 `.ts`를 바로 실행한다 — 지울 수 있는 문법만.** enum · 런타임 코드가 있는 namespace · 매개변수 속성 · 데코레이터 · import 별칭은 쓰지 않는다(`tsc`의 `erasableSyntaxOnly`가 막는다). 상대 import는 `.ts` 확장자까지 쓴다([ADR 0003](docs/adr/0003-run-typescript-without-build.md)).
2. **동시성은 DB가 지킨다.** 「같은 대상에 하나만」 · 「한도」 같은 불변식은 제약(고유 · 부분 고유 색인)이나 행 잠금(`SELECT … FOR UPDATE`)으로 막는다 — 앱이 읽고 검사한 뒤 쓰는 것만으로 막지 않는다([ADR 0001](docs/adr/0001-concurrency-guarded-by-database.md)).
3. **시험은 시험 DB에서.** 시험 파일은 `useTestDb()`(`test/helpers.ts`)로 앱 · DB를 받는다 — `src/db.ts` · `app.ts` · `server.ts`를 정적으로 import하면 린트가 막는다.

## 배포

- **운영(GCP)** — Cloud Run(백엔드 · 두 프론트) · Cloud SQL PostgreSQL · Cloud Storage(사진 · 덤프) · Secret Manager · Cloud Scheduler · 가동 검사 알림. 스테이징 · 운영 두 환경을 `deploy/10-base.sh` → `99-teardown.sh` 번호 순 스크립트로 만든다(다시 돌려도 같은 결과). 순서와 사람이 할 일은 [`deploy/README.md`](deploy/README.md) · [`docs/operations/배포.md`](docs/operations/배포.md), 운영은 [`docs/operations/운영.md`](docs/operations/운영.md).
- **데모(무료)** — 백엔드는 Vercel 함수(`api/index.ts`) · DB는 Supabase(트랜잭션 풀러) · 사진은 Supabase Storage · 매시 정각 데이터 되돌림은 Cloudflare Cron Worker(`deploy/demo/worker/`). 데모 모드(`DEMO_MODE=1`)는 체험 계정만 열고 다음 방문자를 막을 수 있는 동작을 403으로 막는다. 실행기는 `deploy/demo/*.sh`(계정 · 팀 · 프로젝트 값은 환경 변수) — [`docs/데모-배포.md`](docs/데모-배포.md).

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
