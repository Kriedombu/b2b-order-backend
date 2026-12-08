// 어드민 플랫폼 시드 — 견본 관리자 14명 · 처음 감사 기록 101줄. 원본은 어드민 레포의 목(../b2b-order-admin lib/mock/accounts.ts SEEDS · lib/mock/audit.ts seed())
// — 공용 목 데이터(db/seed/data.json)에 없는 값이라 여기 옮겼다. 같은 난수(rng 20261020) · 같은 날짜 · 같은 id라 어드민 목과 같은 기록이 나온다
// 견본 계정 비밀번호(admin1234 · operator1234)는 검토 모드에서만 로그인된다 · 초대한 계정은 초대 메일 링크로 비밀번호를 정한다(1.3.0 — 견본 첫 비밀번호 welcome1234는 지움)(src/admin/platform.ts — 어드민 목과 같다)
import type { TransactionSql } from "postgres"

import { hashPassword } from "../password.ts"

export const SAMPLE_LOGINS = [
  { email: "admin@example.com", password: "admin1234", role: "super_admin" },
  { email: "operator@example.com", password: "operator1234", role: "operator" },
] as const

const at = (d: string, hm = "09:00") => `${d}T${hm}:00+09:00`

type Seed = [
  name: string,
  email: string,
  role: string,
  status: string,
  lastLogin: string | null,
  created: string,
]
const SEEDS: Seed[] = [
  [
    "김하늘",
    "admin@example.com",
    "super_admin",
    "active",
    at("2026-10-20", "08:52"),
    at("2025-03-02"),
  ],
  [
    "박서준",
    "operator@example.com",
    "operator",
    "active",
    at("2026-10-20", "09:14"),
    at("2025-03-02"),
  ],
  [
    "최민서",
    "minseo@example.com",
    "super_admin",
    "active",
    at("2026-10-17", "17:40"),
    at("2025-04-11"),
  ],
  [
    "이도윤",
    "doyun@example.com",
    "operator",
    "active",
    at("2026-10-19", "13:05"),
    at("2025-05-20"),
  ],
  [
    "정유나",
    "yuna@example.com",
    "operator",
    "invited",
    null,
    at("2026-10-14", "10:30"),
  ],
  [
    "한지우",
    "jiwoo@example.com",
    "operator",
    "disabled",
    at("2026-08-29", "18:21"),
    at("2025-06-03"),
  ],
  [
    "윤서아",
    "seoa@example.com",
    "operator",
    "active",
    at("2026-10-18", "11:47"),
    at("2025-07-15"),
  ],
  [
    "장도현",
    "dohyeon@example.com",
    "operator",
    "active",
    at("2026-10-16", "15:02"),
    at("2025-08-01"),
  ],
  [
    "임하린",
    "harin@example.com",
    "operator",
    "active",
    at("2026-10-20", "10:26"),
    at("2025-09-09"),
  ],
  [
    "강민재",
    "minjae@example.com",
    "operator",
    "active",
    at("2026-10-11", "09:33"),
    at("2025-11-24"),
  ],
  [
    "송지아",
    "jia@example.com",
    "operator",
    "invited",
    null,
    at("2026-10-19", "16:12"),
  ],
  [
    "배준호",
    "junho@example.com",
    "operator",
    "active",
    at("2026-10-15", "14:58"),
    at("2026-01-05"),
  ],
  [
    "조은비",
    "eunbi@example.com",
    "operator",
    "disabled",
    at("2026-07-30", "09:11"),
    at("2026-02-17"),
  ],
  [
    "신우진",
    "woojin@example.com",
    "operator",
    "active",
    at("2026-10-20", "07:59"),
    at("2026-04-28"),
  ],
]

function rng(seed: number) {
  let s = seed >>> 0
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32
}
const kst = (t: number) =>
  new Date(t + 9 * 3600_000).toISOString().slice(0, 19) + "+09:00"

type Actor = { name: string; email: string }
type Entry = {
  at: string
  actor: Actor
  action: string
  target: { type: string; id: string; label: string } | null
  summary: string
}
const SEED_ACTORS: Actor[] = [
  { name: "김하늘", email: "admin@example.com" },
  { name: "박서준", email: "operator@example.com" },
  { name: "이도윤", email: "doyun@example.com" },
  { name: "윤서아", email: "seoa@example.com" },
  { name: "임하린", email: "harin@example.com" },
  { name: "신우진", email: "woojin@example.com" },
]

/** 처음 감사 기록 — 어드민 목 seed()와 같은 순서 · 같은 값(오래된 것이 1번) */
function auditSeed(): Entry[] {
  const r = rng(20261020)
  const start = Date.UTC(2026, 8, 21, 0) - 9 * 3600_000
  const out: Entry[] = []
  for (let i = 0; i < 96; i++) {
    const actor = SEED_ACTORS[Math.floor(r() * SEED_ACTORS.length)]!
    const t =
      start +
      Math.floor(r() * 30) * 86_400_000 +
      (8 + Math.floor(r() * 11)) * 3600_000 +
      Math.floor(r() * 3600_000)
    const roll = r()
    if (roll < 0.55)
      out.push({
        at: kst(t),
        actor,
        action: "session.login",
        target: null,
        summary: "로그인",
      })
    else if (roll < 0.9)
      out.push({
        at: kst(t),
        actor,
        action: "session.logout",
        target: null,
        summary: "로그아웃",
      })
    else
      out.push({
        at: kst(t),
        actor: { name: actor.name, email: actor.email },
        action: "session.login_failed",
        target: null,
        summary: "비밀번호가 맞지 않음",
      })
  }
  const admin = SEED_ACTORS[0]!
  const fixed: Entry[] = [
    {
      at: at("2026-10-14", "10:30"),
      actor: admin,
      action: "admin.invite",
      target: { type: "admin", id: "U-1005", label: "정유나" },
      summary: "운영자로 초대함",
    },
    {
      at: at("2026-10-19", "16:12"),
      actor: admin,
      action: "admin.invite",
      target: { type: "admin", id: "U-1011", label: "송지아" },
      summary: "운영자로 초대함",
    },
    {
      at: at("2026-09-30", "18:05"),
      actor: admin,
      action: "admin.disable",
      target: { type: "admin", id: "U-1013", label: "조은비" },
      summary: "비활성화함(로그인 막음 · 세션 끝냄)",
    },
    {
      at: at("2026-10-02", "11:20"),
      actor: admin,
      action: "admin.role",
      target: { type: "admin", id: "U-1003", label: "최민서" },
      summary: "역할을 「운영자」에서 「최고 관리자」로 바꿈",
    },
    {
      at: at("2026-10-08", "09:41"),
      actor: { name: "(알 수 없음)", email: "unknown@example.com" },
      action: "session.login_failed",
      target: null,
      summary: "없는 아이디",
    },
  ]
  // 같은 시각이면 넣은 차례 그대로(배열 sort는 안정 정렬 — 어드민 목과 같다)
  return [...out, ...fixed].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

let hashes: Promise<Map<string, string>> | null = null
/** 견본 비밀번호 해시(프로세스마다 한 번) */
const sampleHashes = () =>
  (hashes ??= (async () =>
    new Map([
      ...(await Promise.all(
        SAMPLE_LOGINS.map(
          async (s) => [s.email, await hashPassword(s.password)] as const
        )
      )),
    ]))())

/** 관리자 · 로그인 시도 · 감사 기록을 처음으로(세션은 남긴다) — 같은 트랜잭션에서 */
export async function seedAdmin(tx: TransactionSql) {
  const h = await sampleHashes()
  // DELETE — 리셋과 겹친 읽기 요청과 교착하지 않게(src/seed.ts SEED_TABLES 머리)
  await tx`delete from audit_log`
  await tx`delete from admin_login_attempts`
  await tx`delete from admins`
  await tx`insert into admins ${tx(
    SEEDS.map(([name, email, role, status, lastLogin, created], i) => ({
      id: `U-${1001 + i}`,
      name,
      email,
      role,
      status,
      last_login_at: lastLogin === null ? null : new Date(lastLogin),
      created_at: new Date(created),
      // 견본 둘만 알려진 비밀번호(검토 모드에서만 맞춰 본다) — 나머지 견본은 비밀번호 없음(어드민 목과 같다)
      password_hash: h.get(email) ?? null,
      sample: true,
    }))
  )}`
  await tx`select setval('admin_seq', ${SEEDS.length + 1}, false)`
  const entries = auditSeed()
  await tx`insert into audit_log ${tx(
    entries.map((e, i) => ({
      n: i + 1,
      at: new Date(e.at),
      actor_email: e.actor.email,
      actor_name: e.actor.name,
      action: e.action,
      target_type: e.target?.type ?? null,
      target_id: e.target?.id ?? null,
      target_label: e.target?.label ?? null,
      summary: e.summary,
    }))
  )}`
  await tx`select setval('audit_seq', ${entries.length + 1}, false)`
}
