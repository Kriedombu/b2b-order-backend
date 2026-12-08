# ADR 0003 — 빌드 없이 Node가 `.ts`를 바로 실행한다

- 상태: Accepted
- 날짜: 2026-10-25

## 맥락

Node는 `.ts` 파일의 타입 표기를 지우고 바로 실행할 수 있다(타입 제거 — [Node 문서 — Modules: TypeScript](https://nodejs.org/api/typescript.html)). 이 방식은 타입만 지울 뿐 코드를 바꾸지 않으므로, 지우는 것만으로 JavaScript가 되지 않는 TypeScript 문법(enum · 런타임 코드가 있는 namespace · 매개변수 속성 등)은 실행할 수 없다.

빌드 단계를 두면 소스와 실행 산출물이 갈라지고, 서버 · 스크립트 · 시험 · 마이그레이션마다 빌드 결과를 맞춰야 한다.

## 결정

1. 서버 · 스크립트 · 시험 · 마이그레이션 모두 `node <파일>.ts`로 바로 실행한다. 산출물(`dist/` 등)이 없다.
2. **지울 수 있는 문법만 쓴다** — `erasableSyntaxOnly`를 켜서 enum · 런타임 namespace · 매개변수 속성 · 데코레이터를 `tsc`가 막는다. `verbatimModuleSyntax`로 타입 import는 `import type`으로 적는다.
3. **상대 import는 `.ts` 확장자까지 쓴다**(`allowImportingTsExtensions`).
4. **`tsc`는 타입 검사만 한다**(`noEmit`).
5. 배포처가 TypeScript를 스스로 바꾸는 경우(Vercel 함수 진입 `api/index.ts`)를 위해 `rewriteRelativeImportExtensions`를 켜 둔다 — 내보낼 때 상대 import의 `.ts`를 `.js`로 바꾼다(TypeScript 5.7부터). 이 레포의 `tsc`는 내보내지 않으므로 로컬 · 컨테이너 실행에는 영향이 없다.

## 결과

좋은 점

- 실행하는 파일이 곧 소스다. 스택 추적의 파일 · 줄이 소스와 같다.
- 컨테이너 이미지가 `src` · `db` · `scripts`를 그대로 복사하고 `node src/server.ts`로 시작한다 — 빌드 층이 없다.
- 새 도구(ts-node · tsx · 번들러)가 필요 없다.

치르는 값

- enum 대신 `as const` 배열과 거기서 뽑은 유니온 타입을 쓴다(예: `src/contract-types.ts`의 거절 코드 목록).
- import 별칭(`paths`)을 쓰지 않는다 — 상대 경로를 그대로 쓴다.
- Node 판이 타입 제거를 지원해야 한다 — `package.json` `engines`가 `>=24.18.0 <25`로 묶는다.
- 타입 오류는 실행을 막지 않는다 — `pnpm typecheck`(`tsc`)가 게이트에서 따로 잡는다.

지키는 장치

- `tsconfig.json` — `erasableSyntaxOnly` · `allowImportingTsExtensions` · `verbatimModuleSyntax` · `noEmit`
- `package.json` — `typecheck`(`tsc`)가 `gate:fast`에 들어 있다 · 실행 명령이 모두 `node … .ts`
- `eslint.config.js` — 타입을 보는 규칙(`no-floating-promises` · `no-misused-promises` · `await-thenable`)

## 근거 코드

- `tsconfig.json` — 위 옵션 전부 · 머리 주석에 Node 문서 근거
- `package.json` — `engines` · `dev` · `start` · `db:migrate` · `test`가 모두 `.ts`를 node로 바로 실행 · `typecheck: tsc`
- `Dockerfile` — 빌드 단계 없이 소스를 복사하고 `CMD ["node", "src/server.ts"]`
- `api/index.ts` · `vercel.json` — Vercel 함수 진입(`rewriteRelativeImportExtensions`가 쓰이는 곳)
- `src/contract-types.ts` — enum 대신 `as const` 값 목록

참고: [TypeScript — erasableSyntaxOnly](https://www.typescriptlang.org/tsconfig/#erasableSyntaxOnly) · [TypeScript — rewriteRelativeImportExtensions](https://www.typescriptlang.org/tsconfig/#rewriteRelativeImportExtensions)
