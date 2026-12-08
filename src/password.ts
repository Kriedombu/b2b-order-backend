// 비밀번호 — scrypt(Node 내장 node:crypto · 새 의존성 없음)로 저장한다. 평문은 두지 않는다(시드의 목 비밀번호 test1234도 해시로)
// 모양: scrypt$N$r$p$소금(base64url)$해시(base64url) — 비용을 바꿔도 옛 해시를 검증할 수 있게 값에 싣는다
// 비용 N=2^14 · r=8 · p=1(OWASP Password Storage Cheat Sheet의 scrypt 최소 권고) — 로그인(W5)에서 다시 잰다
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number }
) => Promise<Buffer>

const N = 16_384
const R = 8
const P = 1
const KEYLEN = 32

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scrypt(password, salt, KEYLEN, { N, r: R, p: P })
  return [
    "scrypt",
    N,
    R,
    P,
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$")
}

export async function verifyPassword(
  password: string,
  stored: string
): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split("$")
  if (kind !== "scrypt" || !n || !r || !p || !salt || !hash) return false
  const want = Buffer.from(hash, "base64url")
  const got = await scrypt(
    password,
    Buffer.from(salt, "base64url"),
    want.length,
    {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    }
  )
  return timingSafeEqual(got, want)
}
