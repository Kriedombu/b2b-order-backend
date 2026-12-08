// 계약 연산(contract/openapi.yaml — servers: /api) — 사용자 웹 Next가 같은 출처 /api를 이 주소로 넘기고(src/app.ts가 /api에 단다), 판정 표는 백엔드 직접으로도 부른다
// W4b 얇은 한 줄(상품 목록 조회 + 주문 제출)과 그 줄의 화면 · 판정 표가 부르는 연산만 있다 — 나머지는 W5에서 더했다
// 보는 사람: 쿠키 session → 계정(탈퇴면 손님). 거래처 연산은 손님 401 · 승인 전 403 ACCOUNT_NOT_APPROVED(A2)
// 시험 약속(/review/*)은 검토 모드(REVIEW_MODE=1)에서만 — 일반 실행에서는 없는 주소처럼 404(본문 없음 — 사용자 웹 목 라우트와 같다)
import { type Context, Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { getCookie } from "hono/cookie"

import { admin } from "./admin/api.ts"
import { loadConfig } from "./config.ts"
import { isDemo, isDemoDealer } from "./demo.ts"
import type { Settings } from "./contract-types.ts"
import { sql } from "./db.ts"
import { type Reply, common, reject, send } from "./reply.ts"
import {
  SESSION_COOKIE,
  closeSession,
  openSession,
  sessionAccountId,
  sessionCookieHeader,
} from "./session.ts"
import {
  FILE_MAX,
  changePassword,
  confirmPasswordReset,
  getMySummary,
  getReauth,
  getTaxInfo,
  login,
  reauthenticate,
  requestPasswordReset,
  resubmitSignup,
  saveTaxInfo,
  signup,
  toMe,
  updateProfile,
  uploadFile,
  withdraw,
  updateCompany,
  cancelSignup,
} from "./shop/account.ts"
import {
  addCartLines,
  getCart,
  getQuoteBasket,
  removeCartLine,
  removeQuoteBasketLine,
  setCartQuantity,
} from "./shop/cart.ts"
import {
  type Account,
  type Db,
  loadAccount,
  loadSettings,
} from "./shop/data.ts"
import { expireTransfers, listMails } from "./shop/jobs.ts"
import {
  cancelOrder,
  getOrder,
  listOrders,
  confirmCardPayment,
  listPayments,
  placeOrder,
  startCardPayment,
  reorder,
  requestCancel,
  requestReturn,
  updateRefundAccount,
  withdrawClaim,
} from "./shop/orders.ts"
import {
  getProduct,
  listBanners,
  listCategories,
  listProducts,
} from "./shop/products.ts"
import {
  addQuoteBasketLines,
  getQuote,
  listQuotes,
  requestQuote,
  requoteQuote,
  setQuoteBasketQuantity,
  withdrawQuote,
} from "./shop/quotes.ts"
import {
  createInquiry,
  getInquiry,
  getNotice,
  listFaqs,
  listInquiries,
  listNotices,
} from "./shop/support.ts"
import {
  accountExists,
  loginBadRequest,
  loginNotFound,
  reviewPageSize,
  staffAdvanceOrder,
  staffConfirmTransfer,
  staffDecideSignup,
  staffOfferQuote,
  testReset,
  testGetClock,
  testSetClock,
  testSetPg,
  testSetPrice,
  testUpdateProduct,
} from "./shop/review.ts"

const { reviewMode } = loadConfig()

export const api = new Hono()

// ── 요청 도우미 ────────────────────────────────────────────

/** 본문 JSON — 깨졌으면 undefined(연산이 400으로 답한다 — 목 jsonBody와 같다) */
const jsonBody = (c: Context): Promise<unknown> =>
  c.req.json<unknown>().catch(() => undefined)
const keyOf = (c: Context) => c.req.header("Idempotency-Key") ?? null
const token = (c: Context) => getCookie(c, SESSION_COOKIE)

/** 질의 값 — 있으면 Number(빈 값 · 글자면 NaN → 연산이 400), 없으면 undefined(목 라우트와 같다) */
const num = (c: Context, k: string) => {
  const v = c.req.query(k)
  return v === undefined ? undefined : Number(v)
}
const text = (c: Context, k: string) => c.req.query(k)
const flag = (c: Context, k: string) => {
  const v = c.req.query(k)
  return v === "true" ? true : v === "false" ? false : undefined
}

/** 세션 토큰 → 계정(승인 전 포함) — 없거나 탈퇴면 null. db는 트랜잭션일 수 있다(재전송 기록 안에서 계정을 볼 때) */
async function accountByToken(
  db: Db,
  t: string | undefined
): Promise<Account | null> {
  const id = await sessionAccountId(db, t)
  const acc = id ? await loadAccount(db, id) : null
  return acc && acc.status !== "withdrawn" ? acc : null
}
/** 로그인한 계정(승인 전 포함) — 손님이면 null. 탈퇴 계정은 손님 */
const accountOf = (c: Context) => accountByToken(sql, token(c))
const dealerOf = async (c: Context) => {
  const acc = await accountOf(c)
  return acc?.status === "approved" ? acc : null
}

type Guard = { acc: Account; fail: null } | { acc: null; fail: Reply }

/** 거래처(승인) — 손님 401 · 승인 전 · 반려 403 */
async function requireDealer(c: Context, rules: Settings): Promise<Guard> {
  const acc = await accountOf(c)
  if (!acc)
    return {
      acc: null,
      fail: common(rules, 401, "UNAUTHORIZED", "unauthorized"),
    }
  // 정지된 거래처(1.10.0 · 8-①) — 정지하는 순간 세션을 지우므로 보통은 401이 먼저다(경합 몫)
  if (acc.status === "suspended")
    return {
      acc: null,
      fail: common(rules, 403, "ACCOUNT_SUSPENDED", "account-suspended"),
    }
  if (acc.status !== "approved")
    return {
      acc: null,
      fail: common(rules, 403, "ACCOUNT_NOT_APPROVED", "account-not-approved"),
    }
  return { acc, fail: null }
}

/** 데모의 체험 계정에서 막힌 동작(계약 1.14.0 · 공통 코드 — 문구는 messages의 common 묶음) */
const demoLocked = (rules: Settings) =>
  common(rules, 403, "DEMO_LOCKED", "demo-locked")

/** 로그인 연산 한 벌(승인 전도 — 문의 · 담당자 정보 · 비밀번호) — 손님 401.
 *  demoLock이면 데모의 체험 거래처는 403 DEMO_LOCKED(차례 401 다음 · 다른 403 · 400보다 먼저 — 1.14.0) */
const signedIn =
  (
    run: (c: Context, rules: Settings, acc: Account) => Promise<Reply>,
    demoLock = false
  ) =>
  async (c: Context) => {
    const rules = await loadSettings(sql)
    const acc = await accountOf(c)
    return send(
      c,
      !acc
        ? common(rules, 401, "UNAUTHORIZED", "unauthorized")
        : demoLock && isDemoDealer(acc.id)
          ? demoLocked(rules)
          : acc.status === "suspended"
            ? common(rules, 403, "ACCOUNT_SUSPENDED", "account-suspended")
            : await run(c, rules, acc)
    )
  }
const id = (c: Context, name: string) => c.req.param(name) ?? ""

/** 거래처 연산 한 벌 — 설정을 읽고 · 거래처를 확인하고 · 연산을 부른다 */
const dealer =
  (run: (c: Context, rules: Settings, acc: Account) => Promise<Reply>) =>
  async (c: Context) => {
    const rules = await loadSettings(sql)
    const g = await requireDealer(c, rules)
    return send(c, g.fail ?? (await run(c, rules, g.acc)))
  }

// ── 계정 ───────────────────────────────────────────────────

api.get("/me", async (c) => {
  const acc = await accountOf(c)
  if (acc) return c.json(toMe(acc))
  return send(
    c,
    common(await loadSettings(sql), 401, "UNAUTHORIZED", "unauthorized")
  )
})
api.get(
  "/me/summary",
  dealer((_c, _rules, acc) => getMySummary(sql, acc))
)
api.post("/auth/login", async (c) => {
  const r = await login(sql, await loadSettings(sql), await jsonBody(c))
  if (r.token) c.header("set-cookie", sessionCookieHeader(c.req.raw, r.token))
  return send(c, r)
})
// 올린 파일 — 본문이 상한(4MB + 여분 — 1.14.0 · 합이 Vercel 함수 본문 4.5MB 안)을 넘으면 읽지 않고 409 FILE_INVALID(계약 상한 — 큰 본문을 다 받지 않는다)
api.post(
  "/uploads",
  bodyLimit({
    maxSize: FILE_MAX + 64 * 1024,
    onError: async (c) =>
      send(
        c,
        reject(
          await loadSettings(sql),
          "signup",
          409,
          "FILE_INVALID",
          "signup-rejected"
        )
      ),
  }),
  async (c) => {
    const form = await c.req.formData().catch(() => null)
    const file = form?.get("file")
    return send(
      c,
      await uploadFile(
        sql,
        await loadSettings(sql),
        file instanceof File ? file : null
      )
    )
  }
)
api.post("/signup", async (c) => {
  const r = await signup(
    sql,
    await loadSettings(sql),
    await jsonBody(c),
    keyOf(c)
  )
  if (r.token) c.header("set-cookie", sessionCookieHeader(c.req.raw, r.token))
  return send(c, r)
})
api.post("/signup/resubmit", async (c) =>
  send(
    c,
    await resubmitSignup(
      sql,
      await loadSettings(sql),
      token(c),
      (db) => accountByToken(db, token(c)),
      await jsonBody(c),
      keyOf(c)
    )
  )
)
api.post("/password-reset/request", async (c) =>
  send(c, await requestPasswordReset(sql, await jsonBody(c)))
)
api.post("/password-reset/confirm", async (c) =>
  send(
    c,
    await confirmPasswordReset(sql, await loadSettings(sql), await jsonBody(c))
  )
)
// 비밀번호 다시 확인(계약 1.9.0) — 승인 전도 · 확인은 이 세션(쿠키)에만
api.get(
  "/me/reauth",
  signedIn((c) => getReauth(sql, token(c)))
)
api.post(
  "/me/reauth",
  signedIn(async (c, rules, acc) =>
    reauthenticate(sql, rules, acc, token(c), await jsonBody(c))
  )
)
// 가입 신청 취소(1.10.0 · 정책 ⑬) — 승인 대기 · 반려 계정만 · 세션을 지우고 쿠키도 지운다
api.post("/signup/cancel", async (c) => {
  const r = await cancelSignup(
    sql,
    await loadSettings(sql),
    token(c),
    (db) => accountByToken(db, token(c)),
    keyOf(c)
  )
  if (r.status === 204)
    c.header("set-cookie", sessionCookieHeader(c.req.raw, null))
  return send(c, r)
})
// 회사 연락처(1.10.0 · 8-②) — 승인 거래처만(차례 401 → 403 승인 → 403 다시 확인 → 400)
api.patch(
  "/me/company",
  dealer(async (c, rules, acc) =>
    updateCompany(sql, rules, acc, token(c), await jsonBody(c), keyOf(c))
  )
)
api.post(
  "/me/profile",
  signedIn(async (c, rules, acc) =>
    updateProfile(sql, rules, acc, token(c), await jsonBody(c))
  )
)
api.post(
  "/me/password",
  signedIn(
    async (c, rules, acc) =>
      changePassword(sql, rules, acc, token(c), await jsonBody(c)),
    true
  )
)
api.get(
  "/me/tax-info",
  dealer((_c, _rules, acc) => getTaxInfo(sql, acc))
)
api.post(
  "/me/tax-info",
  dealer(async (c, rules, acc) =>
    saveTaxInfo(sql, rules, acc, await jsonBody(c))
  )
)
api.post("/me/withdraw", async (c) => {
  const rules = await loadSettings(sql)
  // 데모의 체험 거래처는 탈퇴하지 않는다(1.14.0) — 손님이면 아래 연산이 401
  if (isDemo()) {
    const acc = await accountOf(c)
    if (acc && isDemoDealer(acc.id)) return send(c, demoLocked(rules))
  }
  const r = await withdraw(
    sql,
    rules,
    token(c),
    (db) => accountByToken(db, token(c)),
    await jsonBody(c),
    keyOf(c)
  )
  if (r.status < 300)
    c.header("set-cookie", sessionCookieHeader(c.req.raw, null))
  return send(c, r)
})
api.post("/auth/logout", async (c) => {
  await closeSession(sql, token(c))
  c.header("set-cookie", sessionCookieHeader(c.req.raw, null))
  return c.body(null, 204)
})

// ── 상품 · 기준값 ──────────────────────────────────────────

api.get("/products", async (c) =>
  send(
    c,
    await listProducts(sql, await loadSettings(sql), await dealerOf(c), {
      category: text(c, "category"),
      tab: text(c, "tab"),
      q: text(c, "q"),
      field: text(c, "field"),
      inStock: flag(c, "inStock"),
      sort: text(c, "sort"),
      page: num(c, "page"),
      size: num(c, "size"),
    })
  )
)
api.get("/products/:id", async (c) =>
  send(
    c,
    await getProduct(
      sql,
      await loadSettings(sql),
      await dealerOf(c),
      c.req.param("id") ?? ""
    )
  )
)
api.get("/categories", async (c) =>
  send(c, await listCategories(sql, await dealerOf(c)))
)
api.get("/settings", async (c) => c.json(await loadSettings(sql)))
api.get("/banners", async (c) => send(c, await listBanners(sql)))

// ── 장바구니 · 견적함 ──────────────────────────────────────

api.get(
  "/cart",
  dealer((_c, rules, acc) => getCart(sql, rules, acc))
)
api.post(
  "/cart/lines",
  dealer(async (c, rules, acc) =>
    addCartLines(sql, rules, acc, await jsonBody(c), keyOf(c))
  )
)
api.post(
  "/cart/lines/:productId/quantity",
  dealer(async (c, rules, acc) =>
    setCartQuantity(
      sql,
      rules,
      acc,
      c.req.param("productId") ?? "",
      await jsonBody(c),
      keyOf(c)
    )
  )
)
api.post(
  "/cart/lines/:productId/remove",
  dealer((c, rules, acc) =>
    removeCartLine(sql, rules, acc, c.req.param("productId") ?? "")
  )
)
api.get(
  "/quote-basket",
  dealer((_c, _rules, acc) => getQuoteBasket(sql, acc))
)
api.post(
  "/quote-basket/lines",
  dealer(async (c, rules, acc) =>
    addQuoteBasketLines(sql, rules, acc, await jsonBody(c), keyOf(c))
  )
)
api.post(
  "/quote-basket/lines/:productId/quantity",
  dealer(async (c, rules, acc) =>
    setQuoteBasketQuantity(
      sql,
      rules,
      acc,
      id(c, "productId"),
      await jsonBody(c),
      keyOf(c)
    )
  )
)
api.post(
  "/quote-basket/lines/:productId/remove",
  dealer((c, _rules, acc) =>
    removeQuoteBasketLine(sql, acc, c.req.param("productId") ?? "")
  )
)

// ── 주문 ───────────────────────────────────────────────────

api.get(
  "/orders",
  dealer((c, rules, acc) =>
    listOrders(sql, rules, acc, {
      q: text(c, "q"),
      status: text(c, "status"),
      from: text(c, "from"),
      to: text(c, "to"),
      page: num(c, "page"),
      size: num(c, "size"),
    })
  )
)
api.post(
  "/orders",
  dealer(async (c, rules, acc) =>
    placeOrder(sql, rules, acc, await jsonBody(c), keyOf(c))
  )
)
api.get(
  "/orders/:id",
  dealer((c, rules, acc) => getOrder(sql, rules, acc, c.req.param("id") ?? ""))
)
api.post(
  "/orders/:id/cancel",
  dealer((c, rules, acc) =>
    cancelOrder(sql, rules, acc, c.req.param("id") ?? "", keyOf(c))
  )
)

api.post(
  "/orders/:id/payments",
  dealer((c, rules, acc) =>
    startCardPayment(sql, rules, acc, id(c, "id"), keyOf(c))
  )
)
api.post(
  "/orders/:id/payments/confirm",
  dealer(async (c, rules, acc) =>
    confirmCardPayment(
      sql,
      rules,
      acc,
      id(c, "id"),
      await jsonBody(c),
      keyOf(c),
      reviewMode
    )
  )
)
api.post(
  "/orders/:id/cancel-request",
  dealer(async (c, rules, acc) =>
    requestCancel(sql, rules, acc, id(c, "id"), await jsonBody(c), keyOf(c))
  )
)
api.post(
  "/quotes/:id/withdraw",
  dealer(async (c, rules, acc) =>
    withdrawQuote(sql, rules, acc, id(c, "id"), keyOf(c))
  )
)
api.post(
  "/orders/:id/claim/withdraw",
  dealer(async (c, rules, acc) =>
    withdrawClaim(sql, rules, acc, id(c, "id"), keyOf(c))
  )
)
api.patch(
  "/orders/:id/refund-account",
  dealer(async (c, rules, acc) =>
    updateRefundAccount(
      sql,
      rules,
      acc,
      token(c),
      id(c, "id"),
      await jsonBody(c),
      keyOf(c)
    )
  )
)
api.post(
  "/orders/:id/return-request",
  dealer(async (c, rules, acc) =>
    requestReturn(sql, rules, acc, id(c, "id"), await jsonBody(c), keyOf(c))
  )
)
api.post(
  "/orders/:id/reorder",
  dealer((c, rules, acc) => reorder(sql, rules, acc, id(c, "id"), keyOf(c)))
)
api.get(
  "/payments",
  dealer((c, rules, acc) =>
    listPayments(sql, rules, acc, {
      page: num(c, "page"),
      size: num(c, "size"),
    })
  )
)

// ── 견적 ───────────────────────────────────────────────────

api.get(
  "/quotes",
  dealer((c, rules, acc) =>
    listQuotes(sql, rules, acc, {
      status: text(c, "status"),
      page: num(c, "page"),
      size: num(c, "size"),
    })
  )
)
api.post(
  "/quotes",
  dealer(async (c, rules, acc) =>
    requestQuote(sql, rules, acc, await jsonBody(c), keyOf(c))
  )
)
api.get(
  "/quotes/:id",
  dealer((c, rules, acc) => getQuote(sql, rules, acc, id(c, "id")))
)
/** 같은 품목으로 다시 요청(1.11.0 · 가) */
api.post(
  "/quotes/:id/requote",
  dealer(async (c, rules, acc) =>
    requoteQuote(sql, rules, acc, id(c, "id"), await jsonBody(c), keyOf(c))
  )
)

// ── 고객 지원 ──────────────────────────────────────────────

api.get("/notices", async (c) =>
  send(
    c,
    await listNotices(sql, await loadSettings(sql), {
      page: num(c, "page"),
      size: num(c, "size"),
    })
  )
)
api.get("/notices/:id", async (c) =>
  send(c, await getNotice(sql, await loadSettings(sql), id(c, "id")))
)
api.get("/faqs", async (c) => send(c, await listFaqs(sql)))
api.get(
  "/inquiries",
  signedIn((c, rules, acc) =>
    listInquiries(sql, rules, acc, {
      page: num(c, "page"),
      size: num(c, "size"),
    })
  )
)
api.post(
  "/inquiries",
  signedIn(async (c, rules, acc) =>
    createInquiry(sql, rules, acc, await jsonBody(c), keyOf(c))
  )
)
api.get(
  "/inquiries/:id",
  signedIn((c, rules, acc) => getInquiry(sql, rules, acc, id(c, "id")))
)

// ── 시험 약속(x-test-only) ─────────────────────────────────

const review = new Hono()
review.use("*", async (c, next) => {
  if (!reviewMode) return c.body(null, 404)
  return next()
})
review.post("/reset", async (c) => send(c, await testReset(sql)))
review.post("/login", async (c) => {
  const body = (await jsonBody(c)) as { userId?: unknown } | undefined
  const userId = body?.userId
  if (userId === null) {
    await closeSession(sql, token(c))
    c.header("set-cookie", sessionCookieHeader(c.req.raw, null))
    return c.body(null, 204)
  }
  if (typeof userId !== "string") return send(c, loginBadRequest())
  if (!(await accountExists(sql, userId))) return send(c, loginNotFound())
  const t = await openSession(sql, userId)
  c.header("set-cookie", sessionCookieHeader(c.req.raw, t))
  return c.body(null, 204)
})
review.post("/jobs/expire-transfers", async (c) =>
  c.json({ canceled: await expireTransfers(sql) })
)
review.get("/mails", async (c) => c.json(await listMails(sql)))
review.get("/clock", async (c) => send(c, await testGetClock(sql)))
review.post("/clock", async (c) =>
  send(c, await testSetClock(sql, await loadSettings(sql), await jsonBody(c)))
)
review.post("/pg", async (c) =>
  send(c, await testSetPg(sql, await loadSettings(sql), await jsonBody(c)))
)
review.post("/staff/products", async (c) =>
  send(
    c,
    await testUpdateProduct(sql, await loadSettings(sql), await jsonBody(c))
  )
)
review.post("/staff/prices", async (c) =>
  send(c, await testSetPrice(sql, await loadSettings(sql), await jsonBody(c)))
)
review.post("/staff/quotes/:id/offer", async (c) =>
  send(
    c,
    await staffOfferQuote(
      sql,
      await loadSettings(sql),
      id(c, "id"),
      await jsonBody(c)
    )
  )
)
review.post("/staff/orders/:id/confirm-transfer", async (c) =>
  send(c, await staffConfirmTransfer(sql, await loadSettings(sql), id(c, "id")))
)
review.post("/staff/orders/:id/advance", async (c) =>
  send(
    c,
    await staffAdvanceOrder(
      sql,
      await loadSettings(sql),
      id(c, "id"),
      await jsonBody(c)
    )
  )
)
review.post("/staff/signups/:id/decide", async (c) =>
  send(
    c,
    await staffDecideSignup(
      sql,
      await loadSettings(sql),
      id(c, "id"),
      await jsonBody(c)
    )
  )
)
// 계약 밖 검토 도구(판정 #4 — 목과 같은 동작)
review.post("/page-size", async (c) =>
  send(c, await reviewPageSize(sql, await jsonBody(c)))
)
api.route("/review", review)

// 어드민 연산(계약 /admin/*) — src/admin/api.ts
api.route("/admin", admin)
