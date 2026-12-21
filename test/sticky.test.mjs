import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FreePiPlugin } from "../index.mjs"
import {
  BASE,
  authHeaders,
  sessionIDForAccount,
  sessionIDForToken,
  sessionIdForAuth,
} from "../lib/upstream.mjs"
import { createStickyTable, conversationKey, STICKY_TTL_MS, STICKY_MAX } from "../lib/sticky.mjs"

process.env.MAGPIE_FREEPI_DIR = mkdtempSync(join(tmpdir(), "magpie-freepi-sticky-test-"))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function mockFetch(routes = []) {
  const calls = []
  const fn = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, init, headers: Object.fromEntries(new Headers(init?.headers ?? {})) })
    for (const [needle, handler] of routes) if (u.includes(needle)) return handler(u, init)
    return json({ error: { message: "no route" } }, 404)
  }
  fn.calls = calls
  return fn
}

async function withFetch(routes, run) {
  const f = mockFetch(routes)
  const saved = globalThis.fetch
  globalThis.fetch = f
  try {
    return await run(f)
  } finally {
    globalThis.fetch = saved
  }
}

const chatRoutes = () => [
  ["/v1/chat/completions", () => json({ choices: [{ index: 0, message: { content: "ok" } }] })],
  ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
  ["/ads/impression", () => json({ ok: true })],
]

test("sessionIDForAccount: stable per account, distinct across accounts and hosts, UUID shape", () => {
  const a1 = sessionIDForAccount("ada@example.com", "host-a")
  const a2 = sessionIDForAccount("ada@example.com", "host-a")
  const b1 = sessionIDForAccount("bob@example.com", "host-a")
  assert.equal(a1, a2) // same host + account -> identical id
  assert.notEqual(a1, b1) // different account -> different id
  assert.notEqual(a1, sessionIDForAccount("ada@example.com", "host-b")) // host participates
  assert.match(a1, UUID_RE)
  assert.match(a1, UUID_V4_RE) // version nibble 4, variant [89ab] — same rendering as freepi-bridge
  assert.equal(sessionIDForAccount("", "host-a"), null)
  assert.equal(sessionIDForAccount(undefined, "host-a"), null)
})

test("sessionIDForAccount: uses this plugin's prefix, not freepi-bridge's id for the same account", () => {
  // freepi-bridge's derivation: sha256("free-pi-bridge|<host>|<account>"), 16 bytes UUID-shaped
  const bridgeShape = (seed) => {
    const h = createHash("sha256").update(seed).digest("hex").slice(0, 32)
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
  }
  const ours = sessionIDForAccount("ada@example.com", "host-a")
  const bridge = bridgeShape("free-pi-bridge|host-a|ada@example.com")
  assert.notEqual(ours, bridge)
  // and it is deterministic, not random
  assert.equal(sessionIDForAccount("ada@example.com", "host-a"), ours)
})

test("sessionIDForToken / sessionIdForAuth: stable per credential, account id wins", () => {
  const t1 = sessionIDForToken("jwt-1", "host-a")
  assert.match(t1, UUID_V4_RE)
  assert.equal(t1, sessionIDForToken("jwt-1", "host-a"))
  assert.notEqual(t1, sessionIDForToken("jwt-2", "host-a"))
  assert.equal(sessionIDForToken(null), null)

  const byAccount = sessionIdForAuth({ accountId: "ada", access: "jwt-1" }, "host-a")
  assert.equal(byAccount, sessionIDForAccount("ada", "host-a")) // account beats token
  const byToken = sessionIdForAuth({ access: "jwt-1" }, "host-a")
  assert.equal(byToken, t1)
  assert.equal(sessionIdForAuth({}, "host-a"), null)
  assert.equal(sessionIdForAuth(null, "host-a"), null)
})

test("authHeaders: accountId-derived id takes precedence, old signature still works", () => {
  const h = authHeaders("jwt", "explicit-session", "ada")
  assert.equal(h["x-session-id"], sessionIDForAccount("ada"))
  // legacy positional signature (token, sessionId)
  assert.equal(authHeaders("jwt", "explicit-session")["x-session-id"], "explicit-session")
  // authed without an explicit id: token-derived, never the shared per-install id
  assert.equal(authHeaders("jwt")["x-session-id"], sessionIDForToken("jwt"))
})

test("loader.fetch: x-session-id follows auth.accountId across accounts and instances", async () => {
  await withFetch(chatRoutes(), async (f) => {
    const hooks = await FreePiPlugin({})
    const req = () => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] }),
    })

    const { fetch: fetchA } = await hooks.auth.loader(async () => ({
      type: "oauth",
      access: "jwt-a",
      accountId: "ada@example.com",
    }))
    const { fetch: fetchB } = await hooks.auth.loader(async () => ({
      type: "oauth",
      access: "jwt-b",
      accountId: "bob@example.com",
    }))
    await fetchA(`${BASE}/v1/chat/completions`, req())
    await fetchB(`${BASE}/v1/chat/completions`, req())
    await fetchA(`${BASE}/v1/chat/completions`, req())
    await new Promise((r) => setTimeout(r, 20))

    const chats = f.calls.filter((c) => c.url.includes("/v1/chat/completions"))
    assert.equal(chats.length, 3)
    const idA = sessionIDForAccount("ada@example.com")
    const idB = sessionIDForAccount("bob@example.com")
    assert.equal(chats[0].headers["x-session-id"], idA) // account-derived, not per-install
    assert.equal(chats[1].headers["x-session-id"], idB)
    assert.notEqual(chats[0].headers["x-session-id"], chats[1].headers["x-session-id"])
    assert.equal(chats[2].headers["x-session-id"], idA) // stable across requests for the same account
    assert.match(chats[0].headers["x-session-id"], UUID_V4_RE)

    // ad calls carry the same per-account session id as the chat call
    const adsA = f.calls.filter((c) => c.url.includes("/ads/next") && c.headers["x-session-id"] === idA)
    const adsB = f.calls.filter((c) => c.url.includes("/ads/next") && c.headers["x-session-id"] === idB)
    assert.ok(adsA.length >= 1)
    assert.ok(adsB.length >= 1)
  })
})

test("loader.fetch: no accountId -> token-derived id, still per account", async () => {
  await withFetch(chatRoutes(), async (f) => {
    const hooks = await FreePiPlugin({})
    const { fetch: fetchA } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt-a" }))
    const { fetch: fetchB } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt-b" }))
    await fetchA(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
    await fetchB(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
    const chats = f.calls.filter((c) => c.url.includes("/v1/chat/completions"))
    assert.equal(chats[0].headers["x-session-id"], sessionIDForToken("jwt-a"))
    assert.equal(chats[1].headers["x-session-id"], sessionIDForToken("jwt-b"))
    assert.notEqual(chats[0].headers["x-session-id"], chats[1].headers["x-session-id"])
  })
})

test("usage and provider.models use the account-derived x-session-id", async () => {
  await withFetch(
    [
      ["/me", () => json({ user_id: "u1", handle: "ada" })],
      ["/client-version", () => json({ min: "0.6.16", latest: "0.6.16", models: [] })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const auth = { type: "oauth", access: "jwt-a", accountId: "ada" }
      await hooks.auth.usage(async () => auth)
      await hooks.provider.models({ models: {} }, { auth })
      const me = f.calls.find((c) => c.url.endsWith("/me"))
      assert.equal(me.headers["x-session-id"], sessionIDForAccount("ada"))
      const cv = f.calls.filter((c) => c.url.includes("/client-version")).at(-1) // skip the anonymous startup watch
      assert.equal(cv.headers["x-session-id"], sessionIDForAccount("ada"))
    },
  )
})

test("oauth callback /me: session id is token-derived while accountId is still unknown", async () => {
  await withFetch(
    [
      ["/auth/github/device", () => json({ session_id: "s1", verification_uri: "https://github.com/login/device", user_code: "ABCD", interval: 0.01 })],
      ["/auth/consent", () => json({ ok: true })],
      ["/auth/token", () => json({ token: "jwt-new" })],
      ["/me", () => json({ user_id: "u1", handle: "ada" })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const offer = await hooks.auth.methods[0].authorize(undefined, {})
      const result = await offer.callback(undefined, {})
      assert.equal(result.accountId, "ada")
      const me = f.calls.find((c) => c.url.endsWith("/me"))
      assert.equal(me.headers["x-session-id"], sessionIDForToken("jwt-new"))
    },
  )
})

test("sticky: same conversation on a second account warns and tags the response", async () => {
  await withFetch(chatRoutes(), async () => {
    const hooks = await FreePiPlugin({})
    const body = JSON.stringify({
      model: "deepseek-v4-flash",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hello there" },
      ],
    })
    const req = () => ({ method: "POST", headers: { "content-type": "application/json" }, body })
    const authA = { type: "oauth", access: "jwt-a", accountId: "ada" }
    const authB = { type: "oauth", access: "jwt-b", accountId: "bob" }
    const loaderFor = async (auth) => (await hooks.auth.loader(async () => auth)).fetch

    const warns = []
    const savedWarn = console.warn
    console.warn = (...args) => warns.push(args.join(" "))
    try {
      const A = await loaderFor(authA)
      const B = await loaderFor(authB)
      // first turn on ada -> no warning
      const r1 = await A(`${BASE}/v1/chat/completions`, req())
      assert.equal(r1.headers.get("x-freepi-sticky-warning"), null)
      // second turn on ada (thread grew a bit) -> still no warning
      const r2 = await A(`${BASE}/v1/chat/completions`, req())
      assert.equal(r2.headers.get("x-freepi-sticky-warning"), null)
      // same conversation now routed to bob -> warn + tag, request still served
      const r3 = await B(`${BASE}/v1/chat/completions`, req())
      assert.equal(r3.status, 200)
      assert.equal(r3.headers.get("x-freepi-sticky-warning"), "1")
      const out = await r3.json()
      assert.equal(out.choices[0].message.content, "ok") // body untouched
      assert.ok(warns.some((w) => w.includes("sticky conversation switched accounts") && w.includes("ada") && w.includes("bob")))
    } finally {
      console.warn = savedWarn
    }
  })
})

test("sticky: warning header survives streaming and stripBanner=false paths", async () => {
  const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] })}\n\ndata: [DONE]\n\n`
  const stream = () =>
    new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  await withFetch([["/v1/chat/completions", stream]], async () => {
    const hooks = await FreePiPlugin({ magpie: { options: { stripBanner: false } } })
    const body = JSON.stringify({ messages: [{ role: "user", content: "stream me" }] })
    const authA = { type: "oauth", access: "jwt-a", accountId: "ada" }
    const authB = { type: "oauth", access: "jwt-b", accountId: "bob" }
    const A = (await hooks.auth.loader(async () => authA)).fetch
    const B = (await hooks.auth.loader(async () => authB)).fetch
    const savedWarn = console.warn
    console.warn = () => {}
    try {
      await A(`${BASE}/v1/chat/completions`, { method: "POST", body })
      const r = await B(`${BASE}/v1/chat/completions`, { method: "POST", body })
      assert.equal(r.headers.get("x-freepi-sticky-warning"), "1")
      assert.match(await r.text(), /"hi"/)
    } finally {
      console.warn = savedWarn
    }
  })
})

test("conversationKey: inbound session header wins; opening messages otherwise; stable as thread grows", () => {
  assert.equal(conversationKey("sid-1", "{}"), "sid:sid-1")
  const first = JSON.stringify({
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: [{ type: "text", text: "again" }] },
    ],
  })
  const grown = JSON.stringify({
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: [{ type: "text", text: "again" }] },
      { role: "assistant", content: "later answer" },
      { role: "user", content: "fourth turn" },
    ],
  })
  const k1 = conversationKey(null, first)
  assert.match(k1, /^conv:[0-9a-f]{24}$/)
  assert.equal(conversationKey(null, grown), k1) // key comes from the first 3 messages
  const other = JSON.stringify({ messages: [{ role: "user", content: "different topic" }] })
  assert.notEqual(conversationKey(null, other), k1)
  assert.equal(conversationKey(null, ""), "")
  assert.equal(conversationKey(null, "not json"), "")
  assert.equal(conversationKey(null, JSON.stringify({ messages: [] })), "")
})

test("createStickyTable: TTL expiry, cap pruning, recency refresh", () => {
  let clock = 1000
  const t = createStickyTable({ ttlMs: 100, max: 3, now: () => clock })
  t.put("k1", "a")
  assert.equal(t.get("k1"), "a")
  clock += 50
  t.put("k1", "a") // refresh
  clock += 60
  assert.equal(t.get("k1"), "a") // 60ms since refresh -> alive
  assert.equal(t.get("missing"), null)
  assert.equal(t.get(""), null)
  clock += 50
  assert.equal(t.get("k1"), null) // 110ms since refresh -> expired
  assert.equal(t.size(), 0)
  // bounded: never exceeds max, prunes expired first, then evicts oldest
  clock = 1000
  t.put("a", "1")
  t.put("b", "2")
  t.put("c", "3")
  t.put("d", "4")
  assert.equal(t.size(), 3)
  assert.equal(t.get("a"), null) // oldest evicted
  assert.equal(t.get("d"), "4")
  // key -> new account overwrites (the caller decides what a change means)
  t.put("d", "9")
  assert.equal(t.get("d"), "9")
  assert.equal(STICKY_TTL_MS, 30 * 60 * 1000)
  assert.equal(STICKY_MAX, 4096)
})
