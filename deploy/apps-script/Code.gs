// 메일 발송 웹 앱(W7 D3 — deploy/apps-script/README.md) — 백엔드가 mail_outbox의 메일 한 통을 POST하면 이 계정의 Gmail로 보낸다
// 시트에 붙인 스크립트(확장 프로그램 → Apps Script)로 쓴다 — 시트 「발송기록」에 한 줄씩 남긴다(받는 주소는 가림 · 본문 · 토큰은 남기지 않음 — 검수 7-4)
// 비밀: 스크립트 속성 MAIL_SECRET(32자 이상 무작위 — 백엔드와 같은 값). 코드 · 시트 · 로그에 값을 쓰지 않는다
// 웹 앱은 HTTP 상태를 고를 수 없다(늘 200) — 결과는 본문 JSON의 ok · error로 본다

var LOG_SHEET = "발송기록"
var SECRET_MIN = 32
var SUBJECT_MAX = 250
var BODY_MAX = 100000
var EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/

/** 백엔드가 부르는 곳 — 본문 JSON { secret, id, to, subject, body } */
function doPost(e) {
  var req
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || "")
  } catch (err) {
    return reply_({ ok: false, error: "bad_request" })
  }
  if (!secretOk_(req && req.secret))
    return reply_({ ok: false, error: "unauthorized" })

  var id =
    typeof req.id === "string" || typeof req.id === "number"
      ? String(req.id).slice(0, 64)
      : ""
  var to = typeof req.to === "string" ? req.to.trim() : ""
  var subject = typeof req.subject === "string" ? req.subject : ""
  var body = typeof req.body === "string" ? req.body : ""
  if (
    !EMAIL_RE.test(to) ||
    !subject ||
    subject.length > SUBJECT_MAX ||
    !body ||
    body.length > BODY_MAX
  )
    return reply_({ ok: false, error: "bad_request" })

  if (MailApp.getRemainingDailyQuota() < 1) {
    record_(id, to, subject, "quota_exceeded")
    return reply_({ ok: false, error: "quota_exceeded" })
  }
  try {
    MailApp.sendEmail({
      to: to,
      subject: subject,
      body: body,
      name: senderName_(),
    })
  } catch (err) {
    // 오류 글에 받는 주소가 실릴 수 있어 이름만 남긴다
    record_(id, to, subject, "send_failed")
    return reply_({ ok: false, error: "send_failed" })
  }
  record_(id, to, subject, "sent")
  return reply_({ ok: true, remaining: MailApp.getRemainingDailyQuota() })
}

/** 주소를 브라우저로 열면 — 살아 있는지만(비밀 · 한도는 보이지 않는다) */
function doGet() {
  return reply_({ ok: true, service: "mail" })
}

/** 편집기에서 한 번 실행 — 권한 승인 + 내 주소로 시험 메일 한 통 + 시트 머리 줄 */
function testSend() {
  if (!secretValue_())
    throw new Error(
      "스크립트 속성 MAIL_SECRET이 없거나 " + SECRET_MIN + "자보다 짧다"
    )
  var me = Session.getEffectiveUser().getEmail()
  MailApp.sendEmail({
    to: me,
    subject: "[시험] 메일 발송 웹 앱",
    body:
      "Apps Script 웹 앱에서 보낸 시험 메일입니다.\n남은 하루 한도: " +
      MailApp.getRemainingDailyQuota(),
    name: senderName_(),
  })
  record_("test", me, "[시험] 메일 발송 웹 앱", "sent")
}

function secretValue_() {
  var v = PropertiesService.getScriptProperties().getProperty("MAIL_SECRET")
  return v && v.length >= SECRET_MIN ? v : null
}

/** 같은 길이의 해시로 바꿔 끝까지 비교한다 — 앞에서 몇 글자 맞았는지가 걸린 시간으로 새지 않게 */
function secretOk_(given) {
  var expected = secretValue_()
  if (!expected || typeof given !== "string") return false
  var a = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    given,
    Utilities.Charset.UTF_8
  )
  var b = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    expected,
    Utilities.Charset.UTF_8
  )
  var diff = 0
  for (var i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

function senderName_() {
  return (
    PropertiesService.getScriptProperties().getProperty("MAIL_SENDER_NAME") ||
    "B2B 주문"
  )
}

/** ab***@example.com — 받는 주소 가림 */
function mask_(addr) {
  var at = addr.indexOf("@")
  if (at < 1) return "***"
  return addr.slice(0, Math.min(2, at)) + "***" + addr.slice(at)
}

/** 시트에 한 줄 — 때 · 보낸 메일 id · 받는 주소(가림) · 제목 · 결과. 기록 실패가 발송 결과를 바꾸지 않게 삼킨다 */
function record_(id, to, subject, result) {
  var lock = LockService.getScriptLock()
  if (!lock.tryLock(5000)) return
  try {
    var book = SpreadsheetApp.getActiveSpreadsheet()
    var sheet = book.getSheetByName(LOG_SHEET)
    if (!sheet) {
      sheet = book.insertSheet(LOG_SHEET)
      sheet.appendRow(["때", "메일 id", "받는 주소(가림)", "제목", "결과"])
    }
    sheet.appendRow([
      new Date(),
      id,
      mask_(to),
      subject.slice(0, SUBJECT_MAX),
      result,
    ])
  } catch (err) {
    console.error("발송기록 실패: " + (err && err.name))
  } finally {
    lock.releaseLock()
  }
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  )
}
