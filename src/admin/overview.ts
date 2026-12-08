// 어드민 대시보드 · 통계(MA21 · M11 · MA14) — 어드민 레포의 목(lib/mock/dashboard.ts · stats.ts)과 같은 기준
// 매출은 결제일 기준(paid_at — 무통장 입금 확인일 · 카드 결제 승인일 · 부가세 포함) − 환불(처리한 날 = refunded_at) = 순매출 · 한국 날짜
// 주문 수는 주문일 기준(취소 포함 — 들어온 주문). 「오늘」은 시험 시계(clock.ts)를 따른다
import type { Sql } from "postgres"

import { nowMs } from "../clock.ts"
import type { FileReply, Reply } from "../reply.ts"
import { type BizState, failure } from "./biz.ts"
import { toCsv } from "./csv.ts"
import { badRequest, record } from "./http.ts"
import { type AdminRow, actorOf } from "./platform.ts"

const KST = 9 * 3_600_000
const DAY = 86_400_000
/** 시각 → 한국 날짜 YYYY-MM-DD */
const kstDay = (ms: number) => new Date(ms + KST).toISOString().slice(0, 10)
const dayOf = (d: Date | null) => (d ? kstDay(d.getTime()) : null)
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)
const addMonths = (d: string, n: number) => {
  const [y, m] = d.split("-").map(Number) as [number, number]
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10)
}

type OrderRow = {
  account_id: string
  status: string
  pay_method: string
  placed_at: Date
  paid_at: Date | null
  refunded_at: Date | null
  total: number
}
const loadOrders = (sql: Sql) => sql<OrderRow[]>`
  select account_id, status, pay_method, placed_at, paid_at, refunded_at, total from orders`
/** 창에 닿는 주문만(1.10.0 — 주문 전체를 읽던 것을 기간으로 거름 · 주문일 · 결제일 · 환불일 가운데 하나라도 창 안) */
const loadOrdersIn = (sql: Sql, from: string, to: string) => {
  const a = new Date(`${from}T00:00:00+09:00`)
  const b = new Date(`${to}T23:59:59.999+09:00`)
  return sql<OrderRow[]>`
    select account_id, status, pay_method, placed_at, paid_at, refunded_at, total from orders
    where placed_at between ${a} and ${b} or paid_at between ${a} and ${b} or refunded_at between ${a} and ${b}`
}

type Figure = { paid: number; refunded: number; net: number; count: number }
function figureOf(orders: OrderRow[], inRange: (day: string) => boolean) {
  const hit = (d: Date | null) => {
    const day = dayOf(d)
    return day !== null && inRange(day)
  }
  const paidRows = orders.filter((o) => hit(o.paid_at))
  const paid = paidRows.reduce((n, o) => n + o.total, 0)
  const refunded = orders
    .filter((o) => hit(o.refunded_at))
    .reduce((n, o) => n + o.total, 0)
  return {
    paid,
    refunded,
    net: paid - refunded,
    count: paidRows.length,
    orders: orders.filter((o) => hit(o.placed_at)).length,
  }
}
const salesOf = ({ paid, refunded, net, count }: Figure): Figure => ({
  paid,
  refunded,
  net,
  count,
})

/** GET /admin/dashboard — 처리할 일 아홉(수와 그 목록 주소 · 1.8.0 출고 준비 대기 · 환불 대기) · 오늘 · 이번 달 매출. 검토 상태 empty · error */
export async function getDashboard(sql: Sql, st: BizState): Promise<Reply> {
  if (st === "error") return failure()
  const today = kstDay(await nowMs(sql))
  const month = today.slice(0, 7)
  const zero = st === "empty"
  const [c] = await sql<
    {
      signups: number
      quotes: number
      transfers: number
      prepares: number
      shipments: number
      cancels: number
      returns: number
      refunds: number
      inquiries: number
    }[]
  >`select
    (select count(*)::int from accounts where status = 'pending') as signups,
    (select count(*)::int from quotes where status = 'requested') as quotes,
    (select count(*)::int from orders where status = 'awaiting_payment' and pay_method = 'transfer') as transfers,
    (select count(*)::int from orders where status = 'paid') as prepares,
    (select count(*)::int from orders where status = 'preparing') as shipments,
    (select count(*)::int from orders where status = 'cancel_requested') as cancels,
    (select count(*)::int from orders where status = 'return_requested') as returns,
    (select count(*)::int from orders where pay_status = 'refund_pending') as refunds,
    (select count(*)::int from inquiries where answer is null) as inquiries`
  const count = (n: number) => (zero ? 0 : n)
  const todo = [
    {
      key: "signups",
      count: count(c!.signups),
      href: "/signups?status=pending",
    },
    {
      key: "quotes",
      count: count(c!.quotes),
      href: "/quotes?status=requested",
    },
    {
      key: "transfers",
      count: count(c!.transfers),
      href: "/payments?method=transfer&status=pending",
    },
    // 출고 준비 대기(1.8.0 R10) — 결제 완료(무통장 입금 확인 · 카드 승인 뒤) · 「출고 준비」를 누를 주문
    {
      key: "prepares",
      count: count(c!.prepares),
      href: "/orders?status=paid",
    },
    {
      key: "shipments",
      count: count(c!.shipments),
      href: "/orders?status=preparing",
    },
    {
      key: "cancels",
      count: count(c!.cancels),
      href: "/orders?status=cancel_requested",
    },
    {
      key: "returns",
      count: count(c!.returns),
      href: "/orders?status=return_requested",
    },
    // 환불 대기(1.8.0 R17) — 무통장 취소 · 반품 완료 뒤 이체가 남은 결제
    {
      key: "refunds",
      count: count(c!.refunds),
      href: "/payments?status=refund_pending",
    },
    {
      key: "inquiries",
      count: count(c!.inquiries),
      href: "/inquiries?status=waiting",
    },
  ]
  const none: Figure = { paid: 0, refunded: 0, net: 0, count: 0 }
  if (zero)
    return { status: 200, body: { todo, sales: { today: none, month: none } } }
  const orders = await loadOrders(sql)
  return {
    status: 200,
    body: {
      todo,
      sales: {
        today: salesOf(figureOf(orders, (d) => d === today)),
        month: salesOf(figureOf(orders, (d) => d.startsWith(month))),
      },
    },
  }
}

const UNITS = ["day", "week", "month"] as const
const SORTS = ["-net", "-orders", "companyName"] as const
type Unit = (typeof UNITS)[number]

/** 창의 칸들 — [첫날, 끝날](오래된 것부터 · 마지막 칸 끝날은 오늘) */
function buckets(unit: Unit, today: string): [string, string][] {
  const out: [string, string][] = []
  if (unit === "day")
    for (let i = 13; i >= 0; i--) {
      const d = addDays(today, -i)
      out.push([d, d])
    }
  else if (unit === "week") {
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay()
    const monday = addDays(today, -((dow + 6) % 7))
    for (let i = 11; i >= 0; i--) {
      const s = addDays(monday, -7 * i)
      const e = addDays(s, 6)
      out.push([s, e > today ? today : e])
    }
  } else {
    const first = `${today.slice(0, 7)}-01`
    for (let i = 11; i >= 0; i--) {
      const s = addMonths(first, -i)
      const e = addDays(addMonths(s, 1), -1)
      out.push([s, e > today ? today : e])
    }
  }
  return out
}

/** 칸 수 상한(1.10.0 · 결정 ⑪ — 일 92일 · 주 1년 · 월 3년) */
const MAX_BUCKETS: Record<Unit, number> = { day: 92, week: 53, month: 36 }
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** 고른 창의 칸들(1.10.0 · 13-①) — 단위 경계(주 월요일 · 달 1일)로 나누고 첫 칸은 from에서, 끝 칸은 to에서 자른다 */
function rangeBuckets(
  unit: Unit,
  from: string,
  to: string
): [string, string][] {
  const out: [string, string][] = []
  if (unit === "day") {
    for (let d = from; d <= to; d = addDays(d, 1)) out.push([d, d])
    return out
  }
  let s = from
  while (s <= to) {
    let e: string
    if (unit === "week") {
      const dow = new Date(`${s}T00:00:00Z`).getUTCDay()
      e = addDays(s, 6 - ((dow + 6) % 7))
    } else e = addDays(addMonths(`${s.slice(0, 7)}-01`, 1), -1)
    out.push([s, e > to ? to : e])
    s = addDays(e, 1)
  }
  return out
}

/** 단위 · 창 판정 — 틀리면 400 글 */
function windowOf(
  unit: Unit,
  today: string,
  from: string | undefined,
  to: string | undefined
): [string, string][] | string {
  if (from === undefined && to === undefined) return buckets(unit, today)
  if (from === undefined || to === undefined)
    return "기간(from · to)은 둘 다 보내거나 둘 다 빼 주십시오."
  if (
    !DAY_RE.test(from) ||
    !DAY_RE.test(to) ||
    Number.isNaN(Date.parse(from)) ||
    Number.isNaN(Date.parse(to))
  )
    return "기간(from · to)은 YYYY-MM-DD입니다."
  if (from > to) return "기간 첫날(from)이 끝날(to)보다 늦습니다."
  if (to > today) return "기간 끝날(to)은 오늘까지입니다."
  // 칸 수를 세기 전에 길이로 먼저 막는다(끝없는 반복 방지)
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1
  if (days > 3 * 366 + 31)
    return `기간이 너무 깁니다 — ${unit === "day" ? "일 단위는 92일" : unit === "week" ? "주 단위는 53주" : "월 단위는 36개월"}까지입니다.`
  const bs = rangeBuckets(unit, from, to)
  if (bs.length > MAX_BUCKETS[unit])
    return `기간이 너무 깁니다 — ${unit === "day" ? "일 단위는 92일" : unit === "week" ? "주 단위는 53주" : "월 단위는 36개월"}까지입니다.`
  return bs
}

/** GET /admin/stats — 창: from · to가 없으면 day 최근 14일 · week 최근 12주(월요일 시작) · month 최근 12개월. 검토 상태 empty · error */
export async function getStats(
  sql: Sql,
  query: { unit?: string; sort?: string; from?: string; to?: string },
  st: BizState
): Promise<Reply> {
  if (st === "error") return failure()
  const { unit = "day", sort = "-net" } = query
  if (!UNITS.some((u) => u === unit))
    return badRequest("단위(unit)는 day · week · month 가운데 하나입니다.")
  if (!SORTS.some((s) => s === sort))
    return badRequest(
      "정렬(sort)은 -net · -orders · companyName 가운데 하나입니다."
    )
  const today = kstDay(await nowMs(sql))
  const bs = windowOf(unit as Unit, today, query.from, query.to)
  if (typeof bs === "string") return badRequest(bs)
  const from = bs[0]![0]
  const end = bs[bs.length - 1]![1]
  const orders = st === "empty" ? [] : await loadOrdersIn(sql, from, end)
  const between = (a: string, b: string) => (d: string) => d >= a && d <= b
  const series = bs.map(([a, b]) => {
    const f = figureOf(orders, between(a, b))
    return {
      start: a,
      end: b,
      paid: f.paid,
      refunded: f.refunded,
      net: f.net,
      orders: f.orders,
    }
  })
  const all = figureOf(orders, between(from, end))

  const inWindow = (d: Date | null) => {
    const day = dayOf(d)
    return day !== null && day >= from && day <= end
  }
  const byAccount = new Map<
    string,
    { orders: number; paid: number; refunded: number }
  >()
  const acc = (id: string) => {
    const v = byAccount.get(id) ?? { orders: 0, paid: 0, refunded: 0 }
    byAccount.set(id, v)
    return v
  }
  for (const o of orders) {
    if (inWindow(o.placed_at)) acc(o.account_id).orders++
    if (inWindow(o.paid_at)) acc(o.account_id).paid += o.total
    if (inWindow(o.refunded_at)) acc(o.account_id).refunded += o.total
  }
  const names = new Map(
    (
      await sql<
        { id: string; company_name: string }[]
      >`select id, company_name from accounts`
    ).map((a) => [a.id, a.company_name])
  )
  const accounts = [...byAccount].map(([id, v]) => ({
    accountId: id,
    companyName: names.get(id) ?? id,
    orders: v.orders,
    paid: v.paid,
    net: v.paid - v.refunded,
  }))
  accounts.sort((a, b) =>
    sort === "companyName"
      ? a.companyName.localeCompare(b.companyName, "ko")
      : sort === "-orders"
        ? b.orders - a.orders || b.net - a.net
        : b.net - a.net || b.orders - a.orders
  )
  return {
    status: 200,
    body: {
      unit,
      from,
      to: end,
      series,
      totals: salesOf(all),
      orders: all.orders,
      accounts,
    },
  }
}

/** GET /admin/stats/export — 통계와 같은 매개변수 · 같은 계산 · CSV(구간 줄 + 빈 줄 + 거래처별 표) · 운영자도(결정 ⑫) · 감사 excel.stats */
export async function exportStats(
  sql: Sql,
  me: AdminRow,
  query: { unit?: string; sort?: string; from?: string; to?: string },
  st: BizState
): Promise<FileReply> {
  const r = await getStats(sql, query, st)
  if (r.status !== 200) return r
  const b = r.body as {
    unit: string
    from: string
    to: string
    series: {
      start: string
      end: string
      paid: number
      refunded: number
      net: number
      orders: number
    }[]
    accounts: {
      companyName: string
      orders: number
      paid: number
      net: number
    }[]
  }
  const rows: (string | number)[][] = [
    ["구간 시작", "구간 끝", "결제", "환불", "순매출", "주문 수"],
    ...b.series.map((x) => [
      x.start,
      x.end,
      x.paid,
      x.refunded,
      x.net,
      x.orders,
    ]),
    [],
    ["거래처", "주문 수", "결제", "순매출"],
    ...b.accounts.map((a) => [a.companyName, a.orders, a.paid, a.net]),
  ]
  await record(
    sql,
    actorOf(me),
    "excel.stats",
    { type: "stats", id: "export", label: "통계 내려받기" },
    // 어드민 목 stats.ts와 같은 글(단위 이름표 lib/b2b STATS_UNIT_LABEL)
    `통계를 내려받음 — ${{ day: "일", week: "주", month: "월" }[b.unit]} · ${b.from} ~ ${b.to}`
  )
  return {
    status: 200,
    body: toCsv(rows),
    fileTag: `${{ day: "일", week: "주", month: "월" }[b.unit]}-${b.from.slice(0, 10)}_${b.to.slice(0, 10)}`,
  }
}
