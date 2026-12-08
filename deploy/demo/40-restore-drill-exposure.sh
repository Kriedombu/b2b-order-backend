#!/bin/bash
# 데모 Supabase 실측 — 두 가지(docs/데모-배포.md · docs/운영-백업.md)
#   ① 복구 연습: 데모 DB 덤프(public만 — 세션 풀러 5432) → 로컬 Docker DB(compose.yaml)의 빈 DB에 복원 → 표마다 행 수 대조 → 걸린 시간
#      Supabase 클라우드는 모든 열에 pg_attver 옵션을 달아 덤프에 싣는다(일반 PostgreSQL은 모름) → 그 줄만 빼고 복원(RESTORE_DROP_ATTOPTION)
#   ② 노출 점검: public 표의 RLS · anon 권한 · anon 키로 데이터 API(PostgREST · GraphQL) GET — 행 내용은 남기지 않음
#   데모 DB에는 읽기만(덤프 · 카탈로그 · count). 쓰기 · 복원 · 지우기는 로컬에만
#   값의 출처: Supabase 대시보드에서 복사. 결과는 backups/supabase-점검-<시각>.txt(비밀 없음 · gitignore)
# 쓰기: bash deploy/demo/40-restore-drill-exposure.sh   (Docker Desktop이 켜져 있어야 한다)
# shellcheck source=deploy/demo/lib.sh
source "$(dirname "$0")/lib.sh"
export PG_TOOLS=docker PG_IMAGE=postgres:18.6
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKEND/backups"
OUT="$BACKEND/backups/supabase-점검-$STAMP.txt"
DUMP="$BACKEND/backups/supabase-demo-$STAMP.dump"
DRILL_DB="restore_drill_supabase"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; printf '\n## %s\n' "$*" >>"$OUT"; }
# 결과 파일에 함께 — 주소의 계정 · 비밀번호 자리는 가린다
rec() { sed -E 's#://[^[:space:]]*@#://***@#g' | tee -a "$OUT"; }
cleanup() {
  clear_clipboard
  unset SESSION_URL KEY
  (cd "$BACKEND" && docker compose exec -T db psql -U app -d app -qc "drop database if exists ${DRILL_DB} with (force)" >/dev/null 2>&1)
  rm -f "$DUMP"
}
# 어디서 멈추든(set -u 등) 덤프 · 로컬 빈 DB · 클립보드를 치운다 — 덤프 뒤 멈추면 덤프가 남았다(실측)
trap cleanup EXIT
end() {
  cleanup
  printf '\n%s\n' "$1" | tee -a "$OUT"
  exit "${2:-0}"
}
die() { end "✖ $1" 1; }

printf '# Supabase 실측 %s\n' "$STAMP" >"$OUT"

say "0/4 확인"
docker info >/dev/null 2>&1 || die "Docker Desktop이 꺼져 있다 — 켜고 다시 돌린다"
(cd "$BACKEND" && docker compose up -d --wait db >/dev/null 2>&1) || die "로컬 DB 컨테이너를 띄우지 못했다"
LOCAL="$(cd "$BACKEND" && docker compose port db 5432)" || die "로컬 DB 포트를 찾지 못했다"
DRILL_URL="postgres://app:app@$LOCAL/$DRILL_DB"
echo "  ✔ Docker · 로컬 DB $LOCAL" | rec

echo "  ⚠ DB 비밀번호를 새로 만들면(Reset) 백엔드 Vercel의 DATABASE_URL도 고치고 다시 배포해야 데모가 멈추지 않는다"
clip "Supabase 대시보드 → 데모 프로젝트 → 상단 Connect → Connection String → Method 「Session pooler」(포트 5432) 주소를 복사한다. [YOUR-PASSWORD]를 DB 비밀번호로 바꾼 뒤 복사" \
  "$(pooler_re 5432)" \
  "세션 풀러 주소가 아니다(지역 $POOLER_REGION · 포트 5432 · 사용자 postgres.<ref>)"
SESSION_URL="$CLIP"; unset CLIP
REF="$(printf '%s' "$SESSION_URL" | sed -E 's#^postgres(ql)?://postgres\.([a-z0-9]+):.*#\2#')"
clip "Supabase 대시보드 → Project Settings → API Keys → Publishable key(sb_publishable_…)를 복사한다(없으면 Legacy API Keys의 anon 키)" \
  '^(sb_publishable_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$' \
  "publishable · anon 키 꼴이 아니다(sb_publishable_… 또는 eyJ…) — secret 키는 넣지 않는다"
KEY="$CLIP"; unset CLIP

# 매시 정각 되돌림(Cloudflare Cron — 5-8초)과 겹치면 덤프 뒤 행이 바뀌어 대조가 빨강이 된다 — 58-02분은 기다린다
while :; do
  m=$((10#$(date +%M)))
  { [ "$m" -ge 58 ] || [ "$m" -le 2 ]; } || break
  printf '\r  정각 되돌림과 겹치지 않게 기다린다(%s) ' "$(date +%H:%M:%S)"; sleep 20
done

say "1/4 노출 점검(읽기 전용 트랜잭션 · anon 키 GET)"
(cd "$BACKEND" && DATABASE_URL="$SESSION_URL" SUPABASE_URL="https://$REF.supabase.co" SUPABASE_ANON_KEY="$KEY" \
  node scripts/check-supabase-exposure.ts 2>&1) | rec
echo "  exit ${PIPESTATUS[0]}(1 = 열린 표가 있음 · 그 밖의 0이 아닌 값 = 점검 실패)" | rec

say "2/4 덤프(public만 · 도구 $PG_IMAGE)"
t0=$(date +%s)
(cd "$BACKEND" && DATABASE_URL="$SESSION_URL" BACKUP_SCHEMA=public node scripts/db-backup.ts "$DUMP" 2>&1) | rec
[ "${PIPESTATUS[0]}" -eq 0 ] || die "덤프 실패 — 위 줄(backups/supabase-점검-$STAMP.txt)을 본다"

say "3/4 복구 연습(로컬 빈 DB ${DRILL_DB}에 복원 → 행 수 대조)"
(cd "$BACKEND" && docker compose exec -T db psql -U app -d app -qc "drop database if exists $DRILL_DB with (force)" -c "create database $DRILL_DB" 2>&1) | rec
(cd "$BACKEND" && DATABASE_URL="$SESSION_URL" RESTORE_DRILL_URL="$DRILL_URL" RESTORE_DROP_ATTOPTION=pg_attver node scripts/db-restore-drill.ts "$DUMP" 2>&1) | rec
code=${PIPESTATUS[0]}
echo "  exit $code · 덤프부터 대조까지 $(($(date +%s) - t0))초" | rec

# 복원이 실패하면 원인을 남긴다 — 표 정의(DDL)만 · 데이터 없음(예: 「unrecognized parameter "pg_attver"」)
#   ① 이 덤프(pg_dump 18.6)의 DDL ② 같은 서버를 pg_dump 17.11로 뜬 DDL — 둘을 견줘 옵션이 서버에서 오는지 도구 판에서 오는지 가린다
if [ "$code" -ne 0 ]; then
  say "진단 — 표 정의(DDL)만 · 데이터 없음"
  DDL18="$BACKEND/backups/supabase-ddl18-$STAMP.sql"
  DDL17="$BACKEND/backups/supabase-ddl17-$STAMP.sql"
  docker run --rm -i postgres:18.6 pg_restore --schema-only --file=- <"$DUMP" >"$DDL18" 2>&1
  echo "  pg_dump 18.6 DDL $(wc -l <"$DDL18" | tr -d " ")줄 → $DDL18" | rec
  (cd "$BACKEND" && DATABASE_URL="$SESSION_URL" PG_IMAGE=postgres:17.11 node --input-type=module -e \
    "const m = await import('./scripts/lib-pg-tools.ts'); await m.pgTool('pg_dump', ['--schema-only', '--schema=public'], process.env.DATABASE_URL, { stdoutFile: process.argv[1] })" \
    "$DDL17" 2>&1) | rec
  echo "  pg_dump 17.11 DDL $(wc -l <"$DDL17" 2>/dev/null | tr -d " ")줄 → $DDL17" | rec
  for f in "$DDL18" "$DDL17"; do
    echo "  $(basename "$f") — attver · WITH ( 줄 수 $({ grep -cE "attver|WITH \(" "$f" 2>/dev/null || true; })" | rec
    grep -nE -B3 'attver' "$f" 2>/dev/null | head -12 | rec
  done
  say "데이터 API 다시(앞의 503이 비밀번호 바꾼 직후 잠깐인지)"
  (cd "$BACKEND" && DATABASE_URL="$SESSION_URL" SUPABASE_URL="https://$REF.supabase.co" SUPABASE_ANON_KEY="$KEY" \
    node scripts/check-supabase-exposure.ts 2>&1) | grep -E "데이터 API|/rest/v1/|graphql|  ✖ (accounts|products|sessions) " | rec
fi

say "4/4 정리 — 로컬 빈 DB · 덤프 파일 지움"
[ "$code" -eq 0 ] && end "✔ 점검 끝 — 결과 $OUT" 0
end "✖ 복구 연습이 빨강이다 — 결과 $OUT" 1
