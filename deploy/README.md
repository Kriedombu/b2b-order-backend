# 배포 — GCP 서울(W7 D1 A · D2 나)

> Vercel · Supabase · Cloudflare 데모 배포는 이 문서가 아니라 `deploy/demo/` · `docs/데모-배포.md`에 있다. 사람용 운영 안내는 `docs/operations/배포.md`.

스크립트는 **다시 돌려도 같은 결과**다(있으면 두고 없으면 만든다). 변수는 `env.sh` 하나 · 사람마다 다른 값은 `local.env`(커밋 안 함 — `local.env.example`).
비밀 값은 만든 자리에서 Secret Manager로 바로 넣고(표준 입력), 화면 · 로그 · 대화에 찍지 않는다.
모든 명령은 백엔드 레포 맨 위에서 `bash deploy/<파일>`로 — 포그라운드 · 한 명령 10분 안.

## 순서

| #   | 명령                                                                          | 하는 일                                                                                                               |
| --- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 0   | 사람 몫(아래)                                                                 | 결제 · 프로젝트 · gcloud 로그인 · `local.env` · 사람이 넣는 비밀 · Apps Script 웹 앱                                  |
| 1   | `bash deploy/10-base.sh`                                                      | API · 이미지 저장소(최근 3판) · 망(서브넷 · Private Google Access · DB 사설 IP 피어링 · run.app 사설 DNS) · 실행 계정 |
| 2   | `bash deploy/20-secrets.sh`                                                   | 환경마다 무작위 비밀(표면 비밀 둘 · 예약 작업 비밀) · 사람이 넣는 비밀이 있는지 확인                                  |
| 3   | `bash deploy/30-sql.sh`                                                       | Cloud SQL(오래 걸림 — 다 될 때까지 다시 돌린다) · 관리 계정 · 환경마다 DB 주소 비밀                                   |
| 4   | `bash deploy/40-buckets.sh`                                                   | 사진 버킷 둘(공개 읽기 · 목록 없음) · 덤프 버킷(공개 아님 · 6일 · Job은 자기 환경 경로만)                             |
| 5   | `bash deploy/45-images.sh backend` · `stg web` · `stg admin`                  | 이미지만 빌드 · 올리기 — DB를 켜기 전에(한 번에 하나 · 끊겨도 다시 돌리면 이어진다)                                   |
| 6   | `gcloud sql instances patch b2b-pg --project=<ID> --activation-policy=ALWAYS` | DB가 멈춰 있으면 켠다(시간당 요금 시작)                                                                               |
| 7   | `bash deploy/50-backend.sh stg`                                               | DB 준비 Job → 마이그레이션 → 백엔드(internal) → 매일 · 복구 실연 · 운영 명령 Job                                      |
| 8   | `bash deploy/55-seed.sh stg b2b_stg`                                          | 시드 — 🔴 업무 표를 모두 지운다 · DB 이름을 손으로 적는다. 프론트 · 확인 전에(시드 전에는 설정이 없어 500)            |
| 9   | `bash deploy/60-front.sh stg web` · `admin`                                   | 공개 서비스                                                                                                           |
| 10  | `node deploy/check.mjs stg --write` · `node deploy/speed.mjs stg --runs 1`    | 배포 확인 · 콜드 측정(예약 작업 · 가동 검사가 깨우기 전에)                                                            |
| 11  | `bash deploy/70-schedule.sh stg`                                              | 입금 기한 5분 · 매일 04:00                                                                                            |
| 12  | `bash deploy/80-monitor.sh stg`                                               | 가동 검사 셋(체커 3개) + 메일 알림                                                                                    |
| 13  | 5-12를 `prod`로                                                               | 스테이징을 확인한 뒤 · 확인은 `node deploy/check.mjs prod`(`--write` 없이)                                            |

계약을 바꾼 배포는 백엔드(5)를 먼저 · 프론트의 빌드 때 값(Sentry DSN · 토스 클라이언트 키 · 사이트 주소)이 바뀌면 커밋이 같아도 `REBUILD=1 bash deploy/60-front.sh <env> <part>`로 다시 빌드한다(빌드 때 값은 이미지에 굳는다).

## 사람 몫

1. GCP: 결제 계정 · 프로젝트 · 예산 알림(알림만 — Cloud SQL에는 상한이 걸리지 않는다) · `gcloud auth login` · `gcloud config set project <ID>`
2. `cp deploy/local.env.example deploy/local.env` → `PROJECT_ID` · `MAIL_URL`(Apps Script 웹 앱 주소 — 비밀 아님) · `ALERT_EMAIL`
3. 비밀(값이 화면에 나오지 않게 — 값을 복사한 뒤 바로):
   - `bash deploy/put-secret.sh --random b2b-mail-secret` → 클립보드의 값을 Apps Script **스크립트 속성 `MAIL_SECRET`**에 붙여 넣기 → 아무 글이나 복사해 클립보드 덮기
   - 토스 개발자센터 테스트 **시크릿 키** 복사 → `bash deploy/put-secret.sh b2b-toss-secret-key` · **클라이언트 키** 복사 → `bash deploy/put-secret.sh b2b-toss-client-key`
   - Sentry 프로젝트마다 DSN 복사 → `b2b-sentry-dsn-backend` · `b2b-sentry-dsn-web` · `b2b-sentry-dsn-admin`
4. Apps Script 웹 앱: `deploy/apps-script/README.md`

## 자원(이 스크립트가 만드는 것 — 이름 · 지역 · 등급)

| 자원                    | 이름                                                                           | 비용(서울 · 2026-10-29 공식 단가)                                                    |
| ----------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Cloud SQL PostgreSQL 18 | `b2b-pg`(Enterprise · db-f1-micro · SSD 10GiB · 백업 7 · PITR 7일 · 사설 IP만) | 약 $12.2/월 + 백업 몇 센트                                                           |
| DB · 역할               | `b2b_stg` · `b2b_prod`(+ `_drill`) · `b2b_stg_app` · `b2b_prod_app`            | 인스턴스 안                                                                          |
| Cloud Run 서비스 6      | `b2b-{stg,prod}-{backend,web,admin}`(최소 0 · 최대 2)                          | 무료 등급 안(추정 — 가동 검사 · 예약 작업만 하루 약 5,760건 · 실제 청구로 확인 필요) |
| Cloud Run Job           | `b2b-db-setup` · `b2b-{env}-{migrate,daily,drill,ops}`                         | 실행 분만큼(최소 1분 — 무료 등급 안 추정)                                            |
| Scheduler 4             | `b2b-{env}-expire` · `b2b-{env}-daily-run`                                     | 3개 무료 · 넘는 1개 $0.10                                                            |
| 버킷 3                  | 사진 `<프로젝트>-b2b-{stg,prod}-images` · 덤프 `<프로젝트>-b2b-dumps`          | $0.023/GiB-월                                                                        |
| Artifact Registry       | `b2b`(최근 3판)                                                                | 0.5GiB 무료 · 넘으면 약 $0.10/GiB                                                    |
| Secret Manager          | `b2b-*` 15개                                                                   | 6판 무료 · 넘는 판 약 $0.06/월                                                       |
| 망                      | `b2b-vpc` · `b2b-run` · `b2b-psa`(피어링) · DNS 사설 영역 `b2b-run-app`        | 피어링 0 · DNS 영역 $0.20/월                                                         |
| 가동 검사 · 알림        | 환경마다 셋                                                                    | 월 100만 회 무료 · 알림 정책 2027-09 전까지 무료                                     |

남길지 내릴지는 사람이 정한다. 지우기는 `bash deploy/99-teardown.sh`(보기만 — 남은 자원 목록) → 사람 확인 → `bash deploy/99-teardown.sh --delete <프로젝트 ID>`(이 표의 역순 · DB 지우기 보호를 풀고 지움 · 되돌릴 수 없음). 서브넷은 Cloud Run 서비스를 지운 뒤 **1-2시간** 기다려야 지워진다(docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc) — 그 뒤 한 번 더. Cloud SQL을 지우면 자동 백업도 사라진다(남기려면 `FINAL_BACKUP=1`).

쉴 때: `bash deploy/95-rest.sh off`(예약 작업 멈춤 → 가동 검사 지움 → DB 멈춤 — 시간당 요금 멈춤 · 디스크 · 백업은 남음) · 다시: `bash deploy/95-rest.sh on`. DB만 멈추면 `/health` · `/jobs/expire`가 500이 되어 오류 추적 한도를 먹고 알림이 울린다

## 운영 실행(Job — 로컬 기계는 DB 사설 IP에 닿지 않는다)

```bash
# 첫 관리자 초대(견본이 아닌 최고 관리자가 없을 때만 한 번)
gcloud run jobs execute b2b-stg-ops --region=asia-northeast3 --wait \
  --args=scripts/ops.ts,invite-owner,<이메일>,<이름> --update-env-vars=OPS_ACTOR="$(gcloud config get-value account)"
# 최고 관리자 다시 초대(첫 링크가 지났거나 유일한 최고 관리자가 비밀번호를 잊었을 때 — 비밀번호 · 로그인을 지우고 새 링크)
gcloud run jobs execute b2b-stg-ops --region=asia-northeast3 --wait \
  --args=scripts/ops.ts,reinvite-owner,<이메일> --update-env-vars=OPS_ACTOR="$(gcloud config get-value account)"
# 시드(검수용 견본 데이터 — 업무 표를 모두 지운다)
gcloud run jobs execute b2b-stg-ops --region=asia-northeast3 --wait --args=src/seed.ts --update-env-vars=SEED_CONFIRM=b2b_stg
# 오류 추적 시험 오류 한 건(Sentry 「Issues」에서 「Sentry 시험 오류」로 찾는다)
gcloud run jobs execute b2b-stg-ops --region=asia-northeast3 --wait --args=scripts/ops.ts,sentry-test
# 매일 Job 한 번(덤프 → 사진 정리)
gcloud run jobs execute b2b-stg-daily --region=asia-northeast3 --wait
# 복구 실연(덤프 이름은 gcloud storage ls gs://<프로젝트>-b2b-dumps/b2b_stg/)
gcloud run jobs execute b2b-stg-drill --region=asia-northeast3 --wait --args=scripts/db-restore-drill.ts,gs://<프로젝트>-b2b-dumps/b2b_stg/<파일>
```

배포 확인(밖에서 잼 — 실측 기록은 `docs/operations/배포.md` · 이미지에 들어가지 않는다): `node deploy/check.mjs stg --write`(스테이징 — 업로드 · 가입 쿠키까지 · 대기 계정 하나가 남음) · `node deploy/check.mjs prod`(운영 — 틀린 로그인 기록만 남음) · `--sentry`(프론트 브라우저 오류 한 건). 필수 줄이 ✖면 exit 1. 속도: `node deploy/speed.mjs <env> --runs N --label 이름`(재는 때는 파일 머리)

로그인 뒤 브라우저 점검(스테이징만 — 세 엔진 · 거래처 · 관리자 화면 · 뒤로 · 새 탭 · 로그아웃 · 사진 올리기 → 버킷 → 지우기 · 임시 계정은 실행마다 무작위 · 끝나면 잠금): `node deploy/browser.mjs [--engines chromium]`

상태 조회(수 · 불린만 — 메일 · 토큰 가림 · 사진 큐 · DB 연결 수): `gcloud run jobs execute b2b-stg-ops --region=asia-northeast3 --wait --args=scripts/ops.ts,status` · 복구 실연 임시 DB 지우기: `gcloud run jobs execute b2b-db-setup --region=asia-northeast3 --wait --args=scripts/db-setup.ts,--drop-drill`

실행 결과는 `gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="b2b-stg-ops"' --limit=20 --format='value(textPayload)'`.

## 확인한 것 · 남은 추정

- 이미지 안 파일 목록: `docker run --rm --entrypoint find <이미지> /app -path /app/node_modules -prune -o -type f -print` — 2026-10-29 백엔드 107개(src · db · scripts · package.json · 락)
- 관리형 DB의 자동 REST API 닫기: 해당 없음 — Cloud SQL은 자동 REST API를 열지 않는다(데모의 Supabase는 데이터 API를 끈 채로 둔다 — `docs/데모-배포.md` 4절)
- 실측(걸린 시간 · 확인 통과 수)은 `docs/operations/배포.md`
