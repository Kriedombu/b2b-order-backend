// 장바구니 · 견적함 조회(계약 getCart · addCartLines · setCartQuantity · removeCartLine · getQuoteBasket) — 사용자 웹 목 lib/mock/commerce.ts와 같은 판정
// 수량은 MOQ 이상 · 주문 단위 배수 · 재고 안(A6 · A21) · 장바구니는 서버에 저장(A30) · 줄마다 판정(담긴 줄 + 거절 줄) · 모든 줄이 거절이면 409
// 계정의 명령은 계정 줄을 잠그고 한다(select … for update) — 같은 계정의 명령이 동시에 와도 읽고-고치고-쓰기가 섞이지 않는다
import type { Sql } from "postgres"

import {
  CART_REJECTION_CODES,
  type CartRejectionCode,
  type QuoteBasketLineNotice,
  type Settings,
} from "../contract-types.ts"
import { remembered } from "../idempotency.ts"
import { type Reply, common, ok, reject } from "../reply.ts"
import {
  type Account,
  type Db,
  type Product,
  loadAccount,
  loadProducts,
} from "./data.ts"
import {
  QTY_MAX,
  cartCode,
  firstOf,
  noticeOf,
  priceFor,
  toSummary,
  totalsOf,
} from "./rules.ts"

type Lines = { productId: string; quantity: number }[]
export const isQty = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= QTY_MAX

/** CartLinesRequest — 1-50줄 · 같은 상품이 여럿이면 수량을 합친다. 틀리면 null */
export function linesOf(body: unknown): Lines | null {
  const lines = (body as { lines?: unknown } | undefined)?.lines
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 50)
    return null
  const merged = new Map<string, number>()
  for (const l of lines as { productId?: unknown; quantity?: unknown }[]) {
    if (typeof l?.productId !== "string" || !isQty(l.quantity)) return null
    merged.set(l.productId, (merged.get(l.productId) ?? 0) + l.quantity)
  }
  return [...merged].map(([productId, quantity]) => ({ productId, quantity }))
}

export type CartItem = {
  productId: string
  quantity: number
  pricedAt: number | null
}

export async function cartItems(
  db: Db,
  accountId: string
): Promise<CartItem[]> {
  const rows = await db<
    { product_id: string; quantity: number; priced_at: number | null }[]
  >`select product_id, quantity, priced_at from cart_lines where account_id = ${accountId} order by seq`
  return rows.map((r) => ({
    productId: r.product_id,
    quantity: r.quantity,
    pricedAt: r.priced_at,
  }))
}

/** 계약 Cart — 합계는 주문할 수 있는 줄만(주문 불가 줄은 화면이 따로 보인다) */
export async function toCart(db: Db, rules: Settings, acc: Account) {
  const items = await cartItems(db, acc.id)
  const products = new Map(
    (
      await loadProducts(
        db,
        items.map((i) => i.productId)
      )
    ).map((p) => [p.id, p])
  )
  const lines = items.flatMap((item) => {
    const p = products.get(item.productId)
    if (!p) return []
    const packPrice = priceFor(acc, p).packPrice
    return [
      {
        product: toSummary(acc, p),
        quantity: item.quantity,
        lineTotal: packPrice * item.quantity,
        pricedAt: item.pricedAt,
        notice: noticeOf(acc, p, item),
      },
    ]
  })
  const counted = lines.filter((l) => l.notice !== "unavailable")
  return {
    lines,
    totals: totalsOf(
      counted.map((l) => ({
        packPrice: l.product.price?.packPrice ?? 0,
        quantity: l.quantity,
      })),
      rules.vatRate
    ),
    orderable:
      lines.length > 0 &&
      lines.every((l) => l.notice === "none" || l.notice === "price_changed"),
  }
}

export async function getCart(
  sql: Sql,
  rules: Settings,
  acc: Account
): Promise<Reply> {
  return ok(await toCart(sql, rules, acc))
}

/** 줄마다 판정해 담는다(이미 있으면 수량을 더하고 담는 가격을 지금 가격으로) — 담기 · 재주문(W5)이 같이 쓴다. 계정 줄을 잠근 트랜잭션 안에서 */
export async function addLines(
  tx: Db,
  acc: Account,
  lines: Lines
): Promise<{ productId: string; code: CartRejectionCode }[]> {
  const have = new Map(
    (await cartItems(tx, acc.id)).map((i) => [i.productId, i])
  )
  const products = new Map(
    (
      await loadProducts(
        tx,
        lines.map((l) => l.productId)
      )
    ).map((p) => [p.id, p])
  )
  const rejected: { productId: string; code: CartRejectionCode }[] = []
  for (const { productId, quantity } of lines) {
    const p: Product | undefined = products.get(productId)
    const before = have.get(productId)
    const code = cartCode(acc, p, (before?.quantity ?? 0) + quantity)
    if (code) {
      rejected.push({ productId, code })
      continue
    }
    const pricedAt = priceFor(acc, p!).packPrice
    if (before)
      await tx`update cart_lines set quantity = quantity + ${quantity}, priced_at = ${pricedAt}
        where account_id = ${acc.id} and product_id = ${productId}`
    else
      await tx`insert into cart_lines (account_id, product_id, quantity, priced_at)
        values (${acc.id}, ${productId}, ${quantity}, ${pricedAt})`
  }
  return rejected
}

export async function addCartLines(
  sql: Sql,
  rules: Settings,
  acc: Account,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(sql, rules, `cart-add:${acc.id}`, key, body, async (tx) => {
    const lines = linesOf(body)
    if (!lines)
      return common(
        rules,
        400,
        "BAD_REQUEST",
        "bad-request",
        "담을 줄(lines — 1-50줄 · 상품 id · 수량 1 이상)을 보내 주십시오."
      )
    const locked = (await loadAccount(tx, acc.id, { lock: true }))!
    const rejected = await addLines(tx, locked, lines)
    if (rejected.length === lines.length)
      return reject(
        rules,
        "cart",
        409,
        firstOf(
          CART_REJECTION_CODES,
          rejected.map((r) => r.code)
        ),
        "cart-rejected",
        { rejected }
      )
    return ok({ cart: await toCart(tx, rules, locked), rejected })
  })
}

export async function setCartQuantity(
  sql: Sql,
  rules: Settings,
  acc: Account,
  productId: string,
  body: unknown,
  key: string | null
): Promise<Reply> {
  return remembered(
    sql,
    rules,
    `cart-qty:${acc.id}:${productId}`,
    key,
    body,
    async (tx) => {
      const quantity = (body as { quantity?: unknown } | undefined)?.quantity
      if (!isQty(quantity))
        return common(
          rules,
          400,
          "BAD_REQUEST",
          "bad-request",
          "수량(quantity — 1 이상 정수)을 보내 주십시오."
        )
      const locked = (await loadAccount(tx, acc.id, { lock: true }))!
      const item = (await cartItems(tx, acc.id)).find(
        (c) => c.productId === productId
      )
      if (!item)
        return common(
          rules,
          404,
          "NOT_FOUND",
          "not-found",
          "장바구니에 없는 상품입니다. 장바구니를 새로고침해 주십시오."
        )
      const [p] = await loadProducts(tx, [productId])
      const code = cartCode(locked, p, quantity)
      if (code)
        return reject(rules, "cart", 409, code, "cart-rejected", {
          rejected: [{ productId, code }],
        })
      await tx`update cart_lines set quantity = ${quantity}, priced_at = ${priceFor(locked, p!).packPrice}
        where account_id = ${acc.id} and product_id = ${productId}`
      return ok(await toCart(tx, rules, locked))
    }
  )
}

/** 줄 빼기 — 없는 줄이어도 200(지금 장바구니) · 재전송 키 없음(계약) */
export async function removeCartLine(
  sql: Sql,
  rules: Settings,
  acc: Account,
  productId: string
): Promise<Reply> {
  return sql.begin(async (tx) => {
    const locked = (await loadAccount(tx, acc.id, { lock: true }))!
    await tx`delete from cart_lines where account_id = ${acc.id} and product_id = ${productId}`
    return ok(await toCart(tx, rules, locked))
  })
}

/** 견적함(계약 QuoteBasket — 머리글 견적함 수 · U08). 담기 · 수량은 W5.
 *  줄 알림(1.12.0 · 나)은 장바구니 판정 그대로 — 담은 가격이 없어 price_changed는 나오지 않는다(unavailable → qty_rule → stock_short) */
export async function getQuoteBasket(sql: Db, acc: Account): Promise<Reply> {
  const rows = await sql<{ product_id: string; quantity: number }[]>`
    select product_id, quantity from quote_basket_lines where account_id = ${acc.id} order by seq`
  const products = new Map(
    (
      await loadProducts(
        sql,
        rows.map((r) => r.product_id)
      )
    ).map((p) => [p.id, p])
  )
  return ok({
    lines: rows.flatMap((r) => {
      const p = products.get(r.product_id)
      return p
        ? [
            {
              product: toSummary(acc, p),
              quantity: r.quantity,
              notice: noticeOf(acc, p, {
                quantity: r.quantity,
                pricedAt: null,
              }) as QuoteBasketLineNotice,
            },
          ]
        : []
    }),
  })
}

/** 견적함 줄 빼기 — 없는 줄이어도 200(지금 견적함) */
export async function removeQuoteBasketLine(
  sql: Sql,
  acc: Account,
  productId: string
): Promise<Reply> {
  return sql.begin(async (tx) => {
    await loadAccount(tx, acc.id, { lock: true })
    await tx`delete from quote_basket_lines where account_id = ${acc.id} and product_id = ${productId}`
    return getQuoteBasket(tx, acc)
  })
}
