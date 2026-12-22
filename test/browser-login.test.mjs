import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FreePiPlugin } from "../index.mjs"
import { beginBrowserLogin, CONSENT_VERSION } from "../lib/browser-login.mjs"
import { getClientVersion, sessionIDForToken } from "../lib/upstream.mjs"

// Hermetic per-install session id dir, same as test/freepi.test.mjs.
process.env.MAGPIE_FREEPI_DIR = mkdtempSync(join(tmpdir(), "magpie-freepi-test-"))

const BASE = "https://api.freepi.ai"
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

const START_PAYLOAD = {
  session_id: "sess-1",
  poll_secret: "poll-secret",
  confirm_code: "ABCD-1234",
  connect_url: "https://freepi.ai/connect?session=1",
  expires_in: 1800,
  interval: 1,
}

function recordingFetch(handler) {
  const calls = []
  const fn = async (url, init = {}) => {
    const target = String(url)
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined
    calls.push({
      url: target,
      path: new URL(target).pathname,
      body,
      headers: Object.fromEntries(new Headers(init?.headers ?? {})),
    })
    return handler(target, init, calls)
  }
  fn.calls = calls
  return fn
}

async function withFetch(routes, run) {
  const f = recordingFetch(async (url, init) => {
    for (const [needle, handler] of routes) if (url.includes(needle)) return handler(url, init)
    return json({ error: { message: "no route" } }, 404)
  })
  const saved = globalThis.fetch
  globalThis.fetch = f
  try {
    return await run(f)
  } finally {
    globalThis.fetch = saved
  }
}

test("browser login: start carries consent + signin-exp header, poll returns a saved oauth credential", async () => {
  let polls = 0
  const f = recordingFetch(async (url) => {
    if (url.endsWith("/auth/connect/start")) return json(START_PAYLOAD)
    if (url.endsWith("/auth/connect/poll")) {
      polls += 1
      if (polls === 1) return json({ status: "pending", token: "pending", retry_after: 0 })
      return json({ token: "browser-jwt-1" })
    }
    if (url.endsWith("/me")) return json({ user_id: "user-3", handle: "ada" })
    return json({}, 404)
  })
  const offer = await beginBrowserLogin({
    fetchImpl: f,
    base: BASE,
    clientVersion: "0.6.28",
    now: () => 0,
    sleepImpl: async () => {},
  })
  assert.equal(offer.url, "https://freepi.ai/connect?session=1")
  assert.match(offer.instructions, /ABCD-1234/)
  assert.equal(offer.method, "auto")

  const result = await offer.callback(undefined, {})
  assert.equal(result.type, "success")
  assert.equal(result.refresh, "browser-jwt-1")
  assert.equal(result.access, "browser-jwt-1")
  assert.equal(result.expires, 0)
  assert.equal(result.accountId, "ada")
  assert.equal(result.metadata.source, "browser")

  const start = f.calls.find((c) => c.path === "/auth/connect/start")
  assert.equal(start.headers["x-freepi-signin-exp"], "1")
  assert.equal(start.body.consent_version, CONSENT_VERSION)
  assert.equal(start.body.consent_version, "4")
  assert.equal(start.body.client.cli_version, "0.6.28")
  assert.equal(start.body.client.os, process.platform)

  const poll = f.calls.find((c) => c.path === "/auth/connect/poll")
  assert.equal(poll.body.session_id, "sess-1")
  assert.equal(poll.body.poll_secret, "poll-secret")
  // device identity report: only timezone/locale, no credentials
  for (const key of Object.keys(poll.body)) {
    assert.ok(["session_id", "poll_secret", "timezone", "locale"].includes(key), `unexpected poll field ${key}`)
  }

  const me = f.calls.find((c) => c.path === "/me")
  assert.equal(me.headers.authorization, "Bearer browser-jwt-1")
  assert.equal(me.headers["x-session-id"], sessionIDForToken("browser-jwt-1"))
})

test("browser login: 426 retries start once with the refreshed client version", async () => {
  const versions = []
  const f = recordingFetch(async (url, init) => {
    const body = JSON.parse(init.body)
    versions.push(body.client.cli_version)
    if (versions.length === 1) return json({ code: "upgrade_required" }, 426)
    return json({ ...START_PAYLOAD, connect_url: "https://freepi.ai/connect?session=2" })
  })
  const offer = await beginBrowserLogin({
    fetchImpl: f,
    base: BASE,
    clientVersion: "0.6.28",
    refreshVersion: async () => "0.6.31",
  })
  assert.deepEqual(versions, ["0.6.28", "0.6.31"])
  assert.equal(offer.url, "https://freepi.ai/connect?session=2")
})

test("browser login: permanent poll errors stop immediately", async () => {
  const startOnce = (pollHandler) =>
    beginBrowserLogin({
      fetchImpl: recordingFetch(async (url) => {
        if (url.endsWith("/auth/connect/start")) return json(START_PAYLOAD)
        return pollHandler(url)
      }),
      base: BASE,
      clientVersion: "0.6.28",
      now: () => 0,
      sleepImpl: async () => {},
    })

  // unknown session: 404 is permanent, exactly one poll
  let polls = 0
  const p404 = await startOnce(() => {
    polls += 1
    return json({ error: "session_not_found" }, 404)
  })
  const r404 = await p404.callback(undefined, {})
  assert.equal(r404.type, "failed")
  assert.equal(polls, 1)

  const pDenied = await startOnce(() => json({ error: "access_denied" }, 400))
  assert.match((await pDenied.callback(undefined, {})).error, /授权被拒绝/)

  const pConsent = await startOnce(() => json({ code: "consent_required" }, 403))
  assert.match((await pConsent.callback(undefined, {})).error, /使用条款/)

  const pCancelled = await startOnce(() => json({ status: "cancelled" }))
  assert.match((await pCancelled.callback(undefined, {})).error, /已取消/)

  // 408 long-poll timeout retries, then status:expired terminates
  let polls408 = 0
  const p408 = await startOnce(() => {
    polls408 += 1
    if (polls408 === 1) return json({}, 408)
    return json({ status: "expired" })
  })
  const r408 = await p408.callback(undefined, {})
  assert.equal(r408.type, "failed")
  assert.equal(polls408, 2)
  assert.match(r408.error, /已过期/)
})

test("browser login: abort stops before polling, both callback signatures accepted", async () => {
  const make = (counter) =>
    beginBrowserLogin({
      fetchImpl: recordingFetch(async (url) => {
        if (url.endsWith("/auth/connect/start")) return json(START_PAYLOAD)
        counter.n += 1
        return json({ status: "pending", token: "pending" })
      }),
      base: BASE,
      clientVersion: "0.6.28",
      now: () => 0,
      sleepImpl: async () => {},
    })

  const c1 = new AbortController()
  c1.abort()
  const counter1 = { n: 0 }
  const r1 = await (await make(counter1)).callback(c1.signal)
  assert.equal(r1.type, "failed")
  assert.equal(counter1.n, 0)

  const c2 = new AbortController()
  c2.abort()
  const counter2 = { n: 0 }
  const r2 = await (await make(counter2)).callback(undefined, { signal: c2.signal })
  assert.equal(r2.type, "failed")
  assert.equal(counter2.n, 0)
})

test("browser login: transient 5xx backs off and gives up after six failures; slow_down widens interval", async () => {
  let polls = 0
  const sleeps = []
  const f = recordingFetch(async (url) => {
    if (url.endsWith("/auth/connect/start")) return json(START_PAYLOAD)
    polls += 1
    return json({ error: "unavailable" }, 503)
  })
  const offer = await beginBrowserLogin({
    fetchImpl: f,
    base: BASE,
    clientVersion: "0.6.28",
    now: () => 0,
    sleepImpl: async (ms) => {
      sleeps.push(ms)
    },
  })
  const failed = await offer.callback(undefined, {})
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /暂时不可用/)
  assert.equal(polls, 6)
  assert.equal(sleeps.length, 5)
  assert.ok(sleeps.every((ms) => ms >= 1000))

  let slowPolls = 0
  const slowSleeps = []
  const slowFetch = recordingFetch(async (url) => {
    if (url.endsWith("/auth/connect/start")) return json(START_PAYLOAD)
    slowPolls += 1
    if (slowPolls === 1) return json({ code: "slow_down" })
    return json({ token: "jwt-after-slowdown" })
  })
  const slow = await beginBrowserLogin({
    fetchImpl: slowFetch,
    base: BASE,
    clientVersion: "0.6.28",
    now: () => 0,
    sleepImpl: async (ms) => {
      slowSleeps.push(ms)
    },
  })
  const done = await slow.callback(undefined, {})
  assert.equal(done.type, "success")
  assert.equal(done.access, "jwt-after-slowdown")
  assert.equal(slowSleeps[0], 6000) // interval 1s -> slow_down +5s
})

test("browser login: rejects unusable start responses", async () => {
  const badHtml = await beginBrowserLogin({
    fetchImpl: async () => new Response("<html>error</html>", { status: 200, headers: { "content-type": "text/html" } }),
    base: BASE,
    clientVersion: "0.6.28",
  })
  assert.equal(badHtml.type, "failed")

  const httpUrl = await beginBrowserLogin({
    fetchImpl: async () => json({ ...START_PAYLOAD, connect_url: "http://freepi.ai/connect" }),
    base: BASE,
    clientVersion: "0.6.28",
  })
  assert.equal(httpUrl.type, "failed")
  assert.match(httpUrl.error, /可用的登录链接/)

  const noSecret = await beginBrowserLogin({
    fetchImpl: async () => json({ ...START_PAYLOAD, poll_secret: "" }),
    base: BASE,
    clientVersion: "0.6.28",
  })
  assert.equal(noSecret.type, "failed")
})

test("browser login: /me rejection fails the login instead of storing a bad token", async () => {
  const make = (meResponse) =>
    beginBrowserLogin({
      fetchImpl: recordingFetch(async (url) => {
        if (url.endsWith("/auth/connect/start")) return json(START_PAYLOAD)
        if (url.endsWith("/auth/connect/poll")) return json({ token: "browser-jwt-2" })
        return meResponse(url)
      }),
      base: BASE,
      clientVersion: "0.6.28",
      now: () => 0,
      sleepImpl: async () => {},
    })

  const expired = await make(() => json({ error: "unauthorized" }, 401))
  assert.match((await expired.callback(undefined, {})).error, /已失效/)

  const rejected = await make(() => json({ error: "bad" }, 500))
  assert.match((await rejected.callback(undefined, {})).error, /没有接受/)

  const offline = await make(() => {
    throw new Error("ECONNRESET")
  })
  assert.match((await offline.callback(undefined, {})).error, /连不上/)
})

test("plugin exposes both oauth methods and browser login stores the same credential shape as GitHub", async () => {
  await withFetch(
    [
      ["/client-version", () => json({ min: "0.6.28", latest: "0.6.30", models: [] })],
      [
        "/auth/connect/start",
        () => json(START_PAYLOAD),
      ],
      ["/auth/connect/poll", () => json({ token: "browser-jwt-3" })],
      ["/me", () => json({ user_id: "user-9", handle: "grace" })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      assert.equal(hooks.auth.methods.length, 2)
      assert.equal(hooks.auth.methods[0].label, "GitHub 设备码登录")
      assert.equal(hooks.auth.methods[1].label, "浏览器登录")
      assert.equal(hooks.auth.methods[1].type, "oauth")

      // let the startup version watch settle so the live pin is used
      await new Promise((r) => setTimeout(r, 20))
      const offer = await hooks.auth.methods[1].authorize(undefined, {})
      assert.equal(offer.url, START_PAYLOAD.connect_url)
      assert.match(offer.instructions, /ABCD-1234/)

      const result = await offer.callback(undefined, {})
      assert.deepEqual(result, {
        type: "success",
        refresh: "browser-jwt-3",
        access: "browser-jwt-3",
        expires: 0,
        accountId: "grace",
        metadata: { source: "browser", handle: "grace" },
      })

      const start = f.calls.find((c) => c.url.endsWith("/auth/connect/start"))
      assert.equal(start.body.client.cli_version, "0.6.30")
    },
  )
})

test("plugin browser login reports an unreachable upstream as a failure", async () => {
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const offer = await hooks.auth.methods[1].authorize(undefined, {})
    assert.equal(offer.type, "failed")
    assert.match(offer.error, /浏览器登录失败/)
  })
})

test("plugin browser login on a transport error returns failed with the connection message", async () => {
  const saved = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/client-version")) return json({ min: "0.6.28", latest: "0.6.28" })
    throw new Error("ECONNREFUSED")
  }
  try {
    const hooks = await FreePiPlugin({})
    const offer = await hooks.auth.methods[1].authorize(undefined, {})
    assert.equal(offer.type, "failed")
    assert.match(offer.error, /无法连接 free-pi/)
  } finally {
    globalThis.fetch = saved
  }
})

test("getClientVersion is exported for the browser start payload", () => {
  assert.equal(typeof getClientVersion(), "string")
  assert.match(getClientVersion(), /^\d+\.\d+\.\d+$/)
})
