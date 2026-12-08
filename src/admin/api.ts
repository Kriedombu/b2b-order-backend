// 어드민 연산(계약 /admin/* — 사용자 웹 api의 /api 아래 /admin) — 어드민 웹 Next가 같은 출처 /api/admin을 여기로 넘긴다
// 세션은 쿠키 admin_session만(거래처 쿠키 session으로는 401 — 검수 7-6) · 모든 응답 Cache-Control: no-store(어드민 목과 같다)
// 시험 약속(/admin/review/*)은 검토 모드에서만 — 일반 실행 404(본문 없음)
import {
  applyOrders,
  applyPrices,
  exportPrices,
  previewOrders,
  previewPrices,
} from "./imports.ts"
import { type Context, Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { getCookie } from "hono/cookie"

import { loadConfig } from "../config.ts"
import { isDemo, isDemoAdmin, isDemoDealer } from "../demo.ts"
import { sql } from "../db.ts"
import { sweepImages } from "../images.ts"
import { type FileReply, type Reply, send } from "../reply.ts"
import { seed } from "../seed.ts"
import { loadSettings } from "../shop/data.ts"
import { getStore } from "../storage.ts"
import { can, demoLocked, forbidden, type Permission } from "./http.ts"
import {
  arrangeProductImages,
  IMAGE_BODY_MAX,
  imageTooLarge,
  uploadProductImage,
} from "./images.ts"
import {
  ADMIN_COOKIE,
  type AdminRow,
  adminCookie,
  changePassword,
  createSession,
  deleteSession,
  enter,
  getStaff,
  inviteStaff,
  acceptInvite,
  listAdminMails,
  listAudit,
  listStaff,
  resendInvite,
  reviewLogin,
  toMe,
  adminReauthUntil,
  updateMe,
  updateStaff,
  exportAudit,
} from "./platform.ts"
import { kstStamp } from "./csv.ts"
import { seedAdmin } from "./seed.ts"
import { failure, stateOf } from "./biz.ts"
import {
  cancelOrderByStaff,
  confirmCard,
  confirmTransfer,
  getOrder as adminGetOrder,
  getQuote as adminGetQuote,
  listOrders as adminListOrders,
  listPayments as adminListPayments,
  listQuotes as adminListQuotes,
  offerQuote,
  updateOrder,
  updateOrderStatus,
  updateShipment,
  rejectClaim,
  rejectQuote,
} from "./trade.ts"
import {
  createCategory,
  createProduct,
  deleteCategory,
  getProduct,
  listCategories,
  listProducts,
  updateCategory,
  updateProduct,
} from "./catalog.ts"
import {
  BIZ_CERT_MAX,
  bizCertFile,
  replaceBizCert,
  createGrade,
  decideSignup,
  deleteGrade,
  getAccount,
  getSignup,
  listAccountPrices,
  listAccounts,
  listGrades,
  listSignups,
  setAccountPricing,
  updateAccount,
  updateGrade,
  accountBizCertFile,
  resumeAccount,
  suspendAccount,
  pricingImpact,
} from "./dealers.ts"
import { badRequest, invalid } from "./http.ts"
import {
  applyProductUpload,
  exportOrders,
  exportProducts,
  previewProductUpload,
} from "./excel.ts"
import { getDashboard, getStats, exportStats } from "./overview.ts"
import { getSettings, updateSettings } from "./settings.ts"
import {
  answerInquiry,
  createBanner,
  createFaq,
  createNotice,
  deleteBanner,
  deleteFaq,
  deleteNotice,
  getInquiry,
  getNotice,
  listBanners as adminListBanners,
  listFaqs as adminListFaqs,
  listInquiries,
  listNotices as adminListNotices,
  updateBanner,
  updateFaq,
  updateNotice,
} from "./content.ts"

const { reviewMode } = loadConfig()

export const admin = new Hono()
admin.use("*", async (c, next) => {
  await next()
  c.header("cache-control", "no-store")
})

// ── 요청 도우미 ────────────────────────────────────────────

export const jsonBody = (c: Context): Promise<unknown> =>
  c.req.json<unknown>().catch(() => undefined)
export const keyOf = (c: Context) => c.req.header("Idempotency-Key") ?? null
export const token = (c: Context) => getCookie(c, ADMIN_COOKIE)
export const num = (c: Context, k: string) => {
  const v = c.req.query(k)
  return v === undefined ? undefined : Number(v)
}
export const text = (c: Context, k: string) => c.req.query(k)
export const param = (c: Context, k: string) => c.req.param(k) ?? ""
/** https로 왔는가 — 앞단 프록시의 x-forwarded-proto도 본다 */
const isHttps = (c: Context) => {
  const fwd = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim()
  return (fwd ?? new URL(c.req.url).protocol.replace(":", "")) === "https"
}

/** 검토 상태 error면 500(어드민 목 — 플랫폼 쓰기 연산도 흉내 낸다) */
const unlessFailing =
  (run: (c: Context, me: AdminRow) => Promise<Reply>) =>
  (c: Context, me: AdminRow) =>
    stateOf(c) === "error" ? Promise.resolve(failure()) : run(c, me)

/** 로그인한 관리자 연산 한 벌 — need가 있으면 그 권한(역할).
 *  demoLock이 참이면(데모 모드에서만 본다) 403 DEMO_LOCKED — 차례는 401 다음 · 권한 403 · 400보다 먼저(계약 1.14.0) */
export const signedIn =
  (
    run: (c: Context, me: AdminRow) => Promise<Reply>,
    need?: Permission,
    demoLock?: (c: Context, me: AdminRow) => Promise<boolean>
  ) =>
  async (c: Context) => {
    const e = await enter(sql, token(c))
    if (e.fail) return send(c, e.fail)
    if (demoLock && isDemo() && (await demoLock(c, e.me)))
      return send(c, demoLocked())
    if (need && !can(e.me.role, need)) return send(c, forbidden(need))
    return send(c, await run(c, e.me))
  }

// ── 데모의 체험 계정(1.14.0 — src/demo.ts) ───────────────────

/** 체험 관리자 본인 */
const demoSelf = (_c: Context, me: AdminRow) =>
  Promise.resolve(isDemoAdmin(me.email))
/** 대상 관리자(:id)가 체험 관리자 */
const demoStaffTarget = async (c: Context) => {
  const [row] = await sql<{ email: string }[]>`
    select email from admins where id = ${param(c, "id")}`
  return row !== undefined && isDemoAdmin(row.email)
}
/** 대상 거래처(:id)가 체험 거래처 */
const demoDealerTarget = (c: Context) =>
  Promise.resolve(isDemoDealer(param(c, "id")))

// ── 세션 · 내 계정 ─────────────────────────────────────────

/** AdminMe에 이 세션의 다시 확인 창(1.11.0 · 사 — reauthUntil) */
const withReauth = async (c: Context, r: Reply): Promise<Reply> =>
  r.status === 200
    ? {
        ...r,
        body: {
          ...(r.body as object),
          reauthUntil: await adminReauthUntil(sql, token(c)),
        },
      }
    : r

admin.post("/session", async (c) => {
  const r = await createSession(sql, await jsonBody(c), reviewMode)
  if (r.token)
    c.header(
      "set-cookie",
      adminCookie(r.token, r.remember === true, isHttps(c))
    )
  if (r.retryAfter) c.header("retry-after", String(r.retryAfter))
  return send(c, r)
})
admin.delete("/session", async (c) => {
  const r = await deleteSession(sql, token(c))
  c.header("set-cookie", adminCookie(null, false, isHttps(c)))
  return send(c, r)
})
admin.get(
  "/me",
  signedIn(async (c, me) => withReauth(c, { status: 200, body: toMe(me) }))
)
admin.patch(
  "/me",
  signedIn(
    unlessFailing(async (c, me) =>
      withReauth(
        c,
        await updateMe(
          sql,
          await loadSettings(sql),
          me,
          await jsonBody(c),
          keyOf(c)
        )
      )
    )
  )
)
admin.post(
  "/me/password",
  signedIn(
    unlessFailing(async (c, me) =>
      changePassword(
        sql,
        await loadSettings(sql),
        me,
        token(c),
        await jsonBody(c),
        keyOf(c),
        reviewMode
      )
    ),
    undefined,
    demoSelf
  )
)

// ── 관리자 계정 · 감사 기록(최고 관리자만) ──────────────────

admin.get(
  "/staff",
  signedIn(
    (c) =>
      listStaff(
        sql,
        {
          q: text(c, "q"),
          role: text(c, "role"),
          status: text(c, "status"),
          sort: text(c, "sort"),
          page: num(c, "page"),
          size: num(c, "size"),
        },
        stateOf(c)
      ),
    "admins"
  )
)
admin.post(
  "/staff",
  signedIn(
    unlessFailing(async (c, me) =>
      inviteStaff(
        sql,
        await loadSettings(sql),
        me,
        await jsonBody(c),
        keyOf(c),
        reviewMode
      )
    ),
    "admins"
  )
)
admin.post(
  "/staff/:id/invite",
  signedIn(
    unlessFailing(async (c, me) =>
      resendInvite(sql, await loadSettings(sql), me, param(c, "id"), keyOf(c))
    ),
    "admins"
  )
)
// 초대 수락(1.3.0) — 로그인 전(admin_session 없이) · 세션을 만들지 않는다. 직접 주소 막기(공유 비밀)는 앞단 그대로
admin.post("/invites/accept", async (c) =>
  send(c, await acceptInvite(sql, await jsonBody(c)))
)
admin.get(
  "/staff/:id",
  signedIn((c) => getStaff(sql, param(c, "id"), stateOf(c)), "admins")
)
admin.patch(
  "/staff/:id",
  signedIn(
    unlessFailing(async (c, me) =>
      updateStaff(
        sql,
        await loadSettings(sql),
        me,
        param(c, "id"),
        await jsonBody(c),
        keyOf(c)
      )
    ),
    "admins",
    demoStaffTarget
  )
)
/** 감사 기록 내려받기(1.10.0 · R29 · 결정 ⑬) — 최고 관리자(audit 권한) · 비밀번호 다시 확인 */
admin.post("/audit/export", async (c) => {
  const e = await enter(sql, token(c), "audit")
  if (e.fail) return send(c, e.fail)
  return csvOf(
    c,
    await exportAudit(sql, e.me, await jsonBody(c), token(c)),
    "감사-기록"
  )
})
admin.get(
  "/audit",
  signedIn(
    (c) =>
      listAudit(
        sql,
        {
          actor: text(c, "actor"),
          action: text(c, "action"),
          target: text(c, "target"),
          from: text(c, "from"),
          to: text(c, "to"),
          page: num(c, "page"),
          size: num(c, "size"),
        },
        stateOf(c)
      ),
    "audit"
  )
)

// ── 가입 신청 · 거래처 · 등급(M02 ~ M04) ──────────────────

admin.get(
  "/signups",
  signedIn((c) =>
    listSignups(
      sql,
      {
        q: text(c, "q"),
        field: text(c, "field"),
        status: text(c, "status"),
        sort: text(c, "sort"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)
admin.get(
  "/signups/:id",
  signedIn((c, me) => getSignup(sql, me, param(c, "id"), stateOf(c)))
)
/** 사업자등록증 응답 CSP — 어드민 next.config.ts 등록증 규칙과 같은 값 */
export const BIZ_CERT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox"
admin.get("/signups/:id/biz-cert", async (c) => {
  const e = await enter(sql, token(c))
  if (e.fail) return send(c, e.fail)
  const r = await bizCertFile(sql, e.me, param(c, "id"))
  if (!("file" in r)) return send(c, r)
  // 거래처가 올린 파일(SVG 등)을 inline으로 연다 — 안의 스크립트 · 틀 안 열기 · 양식 보내기를 잠근다(어드민 next.config.ts 등록증 규칙과 같은 값 — BE-01).
  // 백엔드 모드에서는 Proxy가 넘긴 이 머리글이 Next 설정을 이기므로 여기 값이 그대로 화면에 간다
  return c.body(new Uint8Array(r.file.data), 200, {
    "content-type": `${r.file.contentType}; charset=utf-8`,
    "content-disposition": "inline",
    "content-security-policy": BIZ_CERT_CSP,
  })
})
admin.post(
  "/signups/:id/decide",
  signedIn(async (c, me) =>
    decideSignup(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/accounts/:id/pricing/impact",
  signedIn((c) =>
    pricingImpact(sql, param(c, "id"), {
      mode: text(c, "mode"),
      except: c.req.queries("except") ?? [],
      categories: c.req.queries("categories") ?? [],
    })
  )
)
admin.post(
  "/accounts/:id/suspend",
  signedIn(
    async (c, me) =>
      suspendAccount(
        sql,
        await loadSettings(sql),
        me,
        param(c, "id"),
        await jsonBody(c),
        keyOf(c)
      ),
    undefined,
    demoDealerTarget
  )
)
admin.post(
  "/accounts/:id/resume",
  signedIn(async (c, me) =>
    resumeAccount(sql, await loadSettings(sql), me, param(c, "id"), keyOf(c))
  )
)
/** 승인된 거래처의 등록증(1.10.0 · 8-③) — 가입 신청 등록증과 같은 꼴 · 같은 CSP */
admin.get("/accounts/:id/biz-cert", async (c) => {
  const e = await enter(sql, token(c))
  if (e.fail) return send(c, e.fail)
  const r = await accountBizCertFile(sql, e.me, param(c, "id"))
  if (!("file" in r)) return send(c, r)
  return c.body(new Uint8Array(r.file.data), 200, {
    "content-type": `${r.file.contentType}; charset=utf-8`,
    "content-disposition": "inline",
    "content-security-policy": BIZ_CERT_CSP,
  })
})
/** 등록증 교체(1.11.0 · 아) — 최고 관리자만 · 본문이 상한을 넘으면 읽지 않고 422 file */
admin.put(
  "/accounts/:id/biz-cert",
  bodyLimit({
    maxSize: BIZ_CERT_MAX + 64 * 1024,
    onError: (c) =>
      send(
        c,
        invalid([
          {
            field: "file",
            message: "파일이 4MB를 넘습니다. 크기를 줄여 다시 올려 주십시오.",
          },
        ])
      ),
  }),
  signedIn(
    async (c, me) =>
      replaceBizCert(
        sql,
        await loadSettings(sql),
        me,
        param(c, "id"),
        await c.req.formData().catch(() => null),
        keyOf(c)
      ),
    "biz_cert"
  )
)
admin.get(
  "/accounts",
  signedIn((c) =>
    listAccounts(
      sql,
      {
        q: text(c, "q"),
        field: text(c, "field"),
        grade: text(c, "grade"),
        status: text(c, "status"),
        sort: text(c, "sort"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)
admin.get(
  "/accounts/:id",
  signedIn((c, me) => getAccount(sql, me, param(c, "id"), stateOf(c)))
)
admin.patch(
  "/accounts/:id",
  signedIn(async (c, me) =>
    updateAccount(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/accounts/:id/prices",
  signedIn((c) =>
    listAccountPrices(
      sql,
      param(c, "id"),
      {
        q: text(c, "q"),
        field: text(c, "field"),
        category: text(c, "category"),
        only: text(c, "only"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)
admin.post(
  "/accounts/:id/pricing",
  signedIn(async (c, me) =>
    setAccountPricing(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/grades",
  signedIn((c) => listGrades(sql, stateOf(c)))
)
admin.post(
  "/grades",
  signedIn(async (c, me) =>
    createGrade(sql, await loadSettings(sql), me, await jsonBody(c), keyOf(c))
  )
)
admin.patch(
  "/grades/:id",
  signedIn(async (c, me) =>
    updateGrade(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c)
    )
  )
)
admin.delete(
  "/grades/:id",
  signedIn(async (c, me) =>
    deleteGrade(sql, await loadSettings(sql), me, param(c, "id"), keyOf(c))
  )
)

// ── 상품 · 분류(M05) ───────────────────────────────────────

admin.get(
  "/products",
  signedIn((c) =>
    listProducts(
      sql,
      {
        q: text(c, "q"),
        field: text(c, "field"),
        category: text(c, "category"),
        stock: text(c, "stock"),
        sale: text(c, "sale"),
        sort: text(c, "sort"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)
admin.post(
  "/products",
  signedIn(async (c, me) =>
    createProduct(
      sql,
      await loadSettings(sql),
      me,
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/products/:id",
  signedIn((c) => getProduct(sql, param(c, "id"), stateOf(c)))
)
// 사진(1.4.0) — 올리기는 multipart(small · large · replace) · 본문이 상한을 넘으면 읽지 않고 409 IMAGE_INVALID(/uploads와 같은 꼴)
admin.post(
  "/products/:id/images",
  bodyLimit({
    maxSize: IMAGE_BODY_MAX,
    onError: (c) => send(c, imageTooLarge()),
  }),
  signedIn(async (c, me) =>
    uploadProductImage(
      sql,
      me,
      param(c, "id"),
      await c.req.formData().catch(() => null),
      stateOf(c)
    )
  )
)
admin.patch(
  "/products/:id/images",
  signedIn(async (c, me) =>
    arrangeProductImages(sql, me, param(c, "id"), await jsonBody(c), stateOf(c))
  )
)
admin.patch(
  "/products/:id",
  signedIn(async (c, me) =>
    updateProduct(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/categories",
  signedIn((c) => listCategories(sql, stateOf(c)))
)
admin.post(
  "/categories",
  signedIn(async (c, me) =>
    createCategory(
      sql,
      await loadSettings(sql),
      me,
      await jsonBody(c),
      keyOf(c)
    )
  )
)
admin.patch(
  "/categories/:id",
  signedIn(async (c, me) =>
    updateCategory(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c)
    )
  )
)
admin.delete(
  "/categories/:id",
  signedIn(async (c, me) =>
    deleteCategory(sql, await loadSettings(sql), me, param(c, "id"), keyOf(c))
  )
)

// ── 견적 · 주문 · 결제(M06 ~ M08) ──────────────────────────

admin.get(
  "/quotes",
  signedIn(async (c) =>
    adminListQuotes(
      sql,
      await loadSettings(sql),
      {
        q: text(c, "q"),
        status: text(c, "status"),
        sort: text(c, "sort"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)
admin.get(
  "/quotes/:id",
  signedIn(async (c) =>
    adminGetQuote(sql, await loadSettings(sql), param(c, "id"), stateOf(c))
  )
)
admin.post(
  "/quotes/:id/offer",
  signedIn(async (c, me) =>
    offerQuote(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/orders",
  signedIn(async (c) =>
    adminListOrders(
      sql,
      await loadSettings(sql),
      {
        q: text(c, "q"),
        accountId: text(c, "accountId"),
        status: text(c, "status"),
        method: text(c, "method"),
        from: text(c, "from"),
        to: text(c, "to"),
        sort: text(c, "sort"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)
admin.get(
  "/orders/:id",
  signedIn(async (c, me) =>
    adminGetOrder(sql, await loadSettings(sql), me, param(c, "id"), stateOf(c))
  )
)
admin.patch(
  "/orders/:id",
  signedIn(async (c, me) =>
    updateOrder(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.post(
  "/orders/:id/status",
  signedIn(async (c, me) =>
    updateOrderStatus(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.patch(
  "/orders/:id/shipment",
  signedIn(async (c, me) =>
    updateShipment(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.post(
  "/orders/:id/confirm-transfer",
  signedIn(async (c, me) =>
    confirmTransfer(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.post(
  "/quotes/:id/reject",
  signedIn(async (c, me) =>
    rejectQuote(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.post(
  "/orders/:id/claim/reject",
  signedIn(async (c, me) =>
    rejectClaim(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.post(
  "/orders/:id/cancel",
  signedIn(async (c, me) =>
    cancelOrderByStaff(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.post(
  "/orders/:id/confirm-card",
  signedIn(async (c, me) =>
    confirmCard(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/payments",
  signedIn((c) =>
    adminListPayments(
      sql,
      {
        q: text(c, "q"),
        method: text(c, "method"),
        status: text(c, "status"),
        sort: text(c, "sort"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)

// ── 고객 지원 · 콘텐츠(M09 · M10) ──────────────────────────

admin.get(
  "/inquiries",
  signedIn((c) =>
    listInquiries(
      sql,
      {
        q: text(c, "q"),
        status: text(c, "status"),
        sort: text(c, "sort"),
        page: num(c, "page"),
        size: num(c, "size"),
      },
      stateOf(c)
    )
  )
)
admin.get(
  "/inquiries/:id",
  signedIn((c) => getInquiry(sql, param(c, "id"), stateOf(c)))
)
admin.post(
  "/inquiries/:id/answer",
  signedIn(async (c, me) =>
    answerInquiry(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/notices",
  signedIn((c) =>
    adminListNotices(
      sql,
      { q: text(c, "q"), page: num(c, "page"), size: num(c, "size") },
      stateOf(c)
    )
  )
)
admin.post(
  "/notices",
  signedIn(async (c, me) =>
    createNotice(
      sql,
      await loadSettings(sql),
      me,
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.get(
  "/notices/:id",
  signedIn((c) => getNotice(sql, param(c, "id")))
)
admin.patch(
  "/notices/:id",
  signedIn(async (c, me) =>
    updateNotice(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)
admin.delete(
  "/notices/:id",
  signedIn(async (c, me) =>
    deleteNotice(sql, await loadSettings(sql), me, param(c, "id"), keyOf(c))
  )
)
admin.get(
  "/faqs",
  signedIn((c) => adminListFaqs(sql, stateOf(c)))
)
admin.post(
  "/faqs",
  signedIn(async (c, me) =>
    createFaq(sql, await loadSettings(sql), me, await jsonBody(c), keyOf(c))
  )
)
admin.patch(
  "/faqs/:id",
  signedIn(async (c, me) =>
    updateFaq(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c)
    )
  )
)
admin.delete(
  "/faqs/:id",
  signedIn(async (c, me) =>
    deleteFaq(sql, await loadSettings(sql), me, param(c, "id"), keyOf(c))
  )
)
admin.get(
  "/banners",
  signedIn((c) => adminListBanners(sql, stateOf(c)))
)
admin.post(
  "/banners",
  signedIn(async (c, me) =>
    createBanner(sql, await loadSettings(sql), me, await jsonBody(c), keyOf(c))
  )
)
admin.patch(
  "/banners/:id",
  signedIn(async (c, me) =>
    updateBanner(
      sql,
      await loadSettings(sql),
      me,
      param(c, "id"),
      await jsonBody(c),
      keyOf(c)
    )
  )
)
admin.delete(
  "/banners/:id",
  signedIn(async (c, me) =>
    deleteBanner(sql, await loadSettings(sql), me, param(c, "id"), keyOf(c))
  )
)

// ── 대시보드 · 통계 · 엑셀 · 운영 설정(M11 ~ M13) ──────────

admin.get(
  "/dashboard",
  signedIn((c) => getDashboard(sql, stateOf(c)))
)
admin.get(
  "/stats",
  signedIn((c) =>
    getStats(
      sql,
      {
        unit: text(c, "unit"),
        sort: text(c, "sort"),
        from: text(c, "from"),
        to: text(c, "to"),
      },
      stateOf(c)
    )
  )
)
admin.get("/stats/export", async (c) => {
  const e = await enter(sql, token(c))
  if (e.fail) return send(c, e.fail)
  const r = await exportStats(
    sql,
    e.me,
    {
      unit: text(c, "unit"),
      sort: text(c, "sort"),
      from: text(c, "from"),
      to: text(c, "to"),
    },
    stateOf(c)
  )
  return csvOf(c, r, "통계")
})
/** 엑셀 내려받기 응답 — 성공이면 text/csv + 내려받기 이름, 실패면 problem+json.
 *  이름 = 이름-[거래처-][기간-]YYYY-MM-DD-HHmmss.csv(만든 한국 시각 · 1.12.0 · 6차 고침 31 — 같은 날 두 번 받아도 겹치지 않는다) */
const csvOf = (c: Context, r: FileReply, name: string): Response => {
  if (r.status !== 200 || typeof r.body !== "string") return send(c, r)
  const parts = [name, r.fileParty, r.fileTag, kstStamp(Date.now())]
  const file = encodeURIComponent(`${parts.filter(Boolean).join("-")}.csv`)
  return c.body(r.body, 200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${file}"; filename*=UTF-8''${file}`,
  })
}
admin.post(
  "/excel/products/preview",
  signedIn(async (c, me) =>
    previewProductUpload(sql, me, await jsonBody(c), stateOf(c))
  )
)
admin.post(
  "/excel/products/apply",
  signedIn(async (c, me) =>
    applyProductUpload(
      sql,
      await loadSettings(sql),
      me,
      await jsonBody(c),
      keyOf(c)
    )
  )
)
/** CSV 파일 바이트(multipart file) — 본문 상한 1MiB + 여분(가져오기 엔진 1.10.0 — 큰 본문을 다 받지 않는다) */
const csvBytes = async (c: Context): Promise<Uint8Array | null> => {
  const form = await c.req.parseBody().catch(() => null)
  const f = form?.file
  return f instanceof File ? new Uint8Array(await f.arrayBuffer()) : null
}
const importLimit = bodyLimit({
  maxSize: 1_048_576 + 64 * 1024,
  onError: (c) =>
    send(
      c,
      invalid([
        {
          field: "file",
          message: "파일이 1MB를 넘습니다. 나눠서 올려 주십시오.",
        },
      ])
    ),
})
// 공급가는 4MiB(src/admin/imports.ts 상한 근거) — 바뀌지 않는 줄까지 든 받은 양식을 그대로 올려도 되게
const priceImportLimit = bodyLimit({
  maxSize: 4 * 1_048_576 + 64 * 1024,
  onError: (c) =>
    send(
      c,
      invalid([
        {
          field: "file",
          message:
            "파일이 4MB를 넘습니다. 바꾼 줄만 남겨 다시 올려 주십시오(바뀌지 않는 줄은 지워도 됩니다).",
        },
      ])
    ),
})
admin.post(
  "/excel/prices/preview",
  priceImportLimit,
  signedIn(async (c, me) => previewPrices(sql, me, await csvBytes(c)))
)
admin.post(
  "/excel/prices/apply",
  signedIn(async (c, me) =>
    applyPrices(sql, await loadSettings(sql), me, await jsonBody(c), keyOf(c))
  )
)
admin.get("/excel/prices", async (c) => {
  const e = await enter(sql, token(c))
  if (e.fail) return send(c, e.fail)
  return csvOf(c, await exportPrices(sql, e.me, text(c, "accountId")), "공급가")
})
admin.post(
  "/excel/orders/preview",
  importLimit,
  signedIn(async (c, me) =>
    previewOrders(sql, await loadSettings(sql), me, await csvBytes(c))
  )
)
admin.post(
  "/excel/orders/apply",
  signedIn(async (c, me) =>
    applyOrders(sql, await loadSettings(sql), me, await jsonBody(c), keyOf(c))
  )
)
admin.get("/excel/products", async (c) => {
  const e = await enter(sql, token(c))
  if (e.fail) return send(c, e.fail)
  const r = await exportProducts(sql, e.me, {
    q: text(c, "q"),
    category: text(c, "category"),
    stock: text(c, "stock"),
    sale: text(c, "sale"),
  })
  return csvOf(c, r, "상품")
})
admin.post("/excel/orders", async (c) => {
  const e = await enter(sql, token(c), "pii_export")
  if (e.fail) return send(c, e.fail)
  const r = await exportOrders(
    sql,
    await loadSettings(sql),
    e.me,
    await jsonBody(c),
    token(c)
  )
  return csvOf(c, r, "주문")
})
admin.get(
  "/settings",
  signedIn((c) => getSettings(sql, stateOf(c)))
)
admin.patch(
  "/settings",
  signedIn(async (c, me) =>
    updateSettings(
      sql,
      await loadSettings(sql),
      me,
      await jsonBody(c),
      keyOf(c),
      stateOf(c)
    )
  )
)

// ── 어드민 시험 약속(x-test-only) ──────────────────────────

const review = new Hono()
review.use("*", async (c, next) => {
  if (!reviewMode) return c.body(null, 404)
  return next()
})
/** 처음으로 — 업무 자료(공용 시드) · 계정표 · 로그인 시도 · 감사 기록 · 재전송 기록(세션은 남긴다) */
review.post("/reset", async (c) => {
  await seed(sql, Date.now())
  await sql.begin((tx) => seedAdmin(tx))
  return c.body(null, 204)
})
/** 관리자에게 보낸 메일(1.3.0 adminTestListMails) — 판정 표가 초대 링크의 토큰을 여기서 읽는다(토큰은 메일 본문에만) */
review.get("/mails", async (c) => c.json(await listAdminMails(sql)))
/** 사진 정리 작업을 지금 한 번(1.4.0 adminTestRunImageSweep) — 시험 시계로 유예를 잰다(선례 testRunExpireJob) */
review.post("/jobs/image-sweep", async (c) => {
  const { deleted } = await sweepImages(sql, getStore())
  return c.json({ deleted })
})
review.post("/login", async (c) => {
  const body = (await jsonBody(c)) as { email?: unknown } | undefined
  const email = typeof body?.email === "string" ? body.email : undefined
  const t = await reviewLogin(sql, email)
  if (!t)
    return send(
      c,
      badRequest(
        "견본 계정 이메일(email)을 보내거나 본문을 비워 첫 견본 계정으로 로그인하십시오."
      )
    )
  c.header("set-cookie", adminCookie(t, false, isHttps(c)))
  return c.body(null, 204)
})
admin.route("/review", review)
