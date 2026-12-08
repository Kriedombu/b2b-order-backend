# 백엔드 이미지(W7 — Cloud Run 서비스 · Job 같은 이미지) — Node 24.18 · .ts를 빌드 없이 바로(타입 제거) · pg_dump 18(매일 덤프 Job)
# 서비스: node src/server.ts(HOST=0.0.0.0 · PORT는 Cloud Run이 준다) · Job: 같은 이미지에 명령만 바꾼다(deploy/ — 마이그레이션 · 덤프 + 사진 정리 · 운영 명령)
# 맥(Apple silicon)에서 빌드할 때는 --platform linux/amd64(Cloud Run은 x86_64만 — docs.cloud.google.com/run/docs/container-contract)
# 들어가는 파일은 .dockerignore(들일 것만 적는 꼴) — 비밀 · .env · 손 시험 산출물 · 문서 · 시험이 들어가지 않는다

FROM node:24.18.0-trixie-slim AS deps
WORKDIR /app
# packageManager(pnpm@11.24.0)를 corepack이 그대로 받는다
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM node:24.18.0-trixie-slim
# pg_dump · pg_restore 18 — PostgreSQL 공식 apt 저장소(PGDG). 서버(Cloud SQL 18)와 같은 큰 판 — 더 새 서버는 덤프하지 못한다(scripts/lib-pg-tools.ts)
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-18 \
  && apt-get purge -y curl \
  && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PG_TOOLS=path
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY src ./src
COPY db ./db
COPY scripts ./scripts
USER node
CMD ["node", "src/server.ts"]
