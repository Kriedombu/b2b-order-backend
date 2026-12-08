// 운영 로그 한 줄 — 등급(severity)과 글(message)이 실린 JSON 한 줄을 표준 출력에 찍는다.
// 등급 없는 글 줄은 운영 로그의 등급 거르기(「ERROR 이상」) · 알림에 걸리지 않는다(배포 뒤 실측 — 시작 줄 · 오류 줄).
// 필드 이름 severity는 실측한 배포처(Cloud Run)의 Cloud Logging이 표준 출력 JSON에서 등급으로 읽는 이름이다
// (docs.cloud.google.com/run/docs/logging 「구조화 로그」). 다른 이름을 읽는 배포처면 여기를 바꾼다
export type Severity = "INFO" | "WARNING" | "ERROR"

export function logLine(severity: Severity, message: string): void {
  process.stdout.write(`${JSON.stringify({ severity, message })}\n`)
}
