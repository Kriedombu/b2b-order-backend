// 린트 — ESLint 9(flat config) + typescript-eslint
// .ts에는 타입을 보는 규칙 셋을 더한다: 기다리지 않은 Promise · Promise를 잘못 넘김 · thenable이 아닌 것을 await —
// 비동기 서버 코드에서 흔하고, 시험이 놓치기 쉬운 결함이다
import js from "@eslint/js"
import tseslint from "typescript-eslint"

export default tseslint.config(
  { ignores: ["node_modules/", "coverage/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          // node:test의 test · describe는 Promise를 돌려주지만 실행기가 기다린다 — 시험 파일 맨 위 호출은 결함이 아니다
          allowForKnownSafeCalls: [
            {
              from: "package",
              package: "node:test",
              name: ["test", "it", "describe", "suite"],
            },
          ],
        },
      ],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
    },
  },
  {
    // 시험 파일은 DB를 여는 모듈을 정적으로 불러오지 않는다 — 시험 DB 주소로 바꾸기 전에 개발 DB에 붙는다
    files: ["test/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["../src/db.ts", "../src/app.ts", "../src/server.ts"].map(
            (name) => ({
              name,
              message:
                "시험은 useTestDb()로 받는다(test/helpers.ts) — DB 주소를 시험 DB로 바꾼 뒤 불러야 한다",
            })
          ),
        },
      ],
    },
  }
)
