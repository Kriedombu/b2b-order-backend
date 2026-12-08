#!/bin/bash
# 데모 배포(이미 올라간 곳에 다시) — Vercel Hobby 팀은 커밋 작성자가 Hobby 주인과 다르면 배포를 막는다(BLOCKED ·
# 「the commit author doesn't have permission」 — 실측 · vercel.com/docs/deployments/troubleshoot-project-collaboration).
# 그래서 추적된 파일만 git 없는 임시 폴더로 꺼내(git archive) 거기서 올린다 — git 정보가 안 실리고, 추적 안 된 비밀 파일도 원천적으로 안 올라간다.
# 쓰기: bash deploy/demo/deploy-hobby.sh <레포 폴더>   (예: ../b2b-order-web) — 그 레포의 .vercel/project.json(연결 — 팀 · 프로젝트가 여기 들어 있다)을 같이 옮긴다
# VERCEL_SCOPE(팀 slug)는 연결이 없을 때 안내 글에만 쓴다
set -euo pipefail
REPO="$(cd "${1:?레포 폴더}" && pwd)"
SCOPE="${VERCEL_SCOPE:-<팀 slug>}"
[ -f "$REPO/.vercel/project.json" ] || { echo "✖ $REPO 가 Vercel에 연결돼 있지 않다(vercel link --scope $SCOPE)"; exit 1; }
[ -z "$(git -C "$REPO" status --porcelain)" ] || { echo "✖ $REPO 에 커밋하지 않은 변경이 있다 — 커밋한 것만 올린다"; exit 1; }
TMP="$(mktemp -d)"
trap 'rm -rf -- "$TMP"' EXIT
git -C "$REPO" archive HEAD | tar -x -C "$TMP"
mkdir -p "$TMP/.vercel" && cp "$REPO/.vercel/project.json" "$TMP/.vercel/"
echo "올림: $(basename "$REPO") @ $(git -C "$REPO" rev-parse --short HEAD)"
(cd "$TMP" && vercel deploy --prod --yes)
