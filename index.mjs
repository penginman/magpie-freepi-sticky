// magpie-freepi — free-pi (api.freepi.ai) provider plugin for magpie.
// Direct upstream relay: GitHub device-flow login, ad-impression gate, live catalog.
// The only exports are the plugin and _internal (for tests); magpie calls every
// exported function as a plugin, so helpers must stay in lib/.

import {
  BASE,
  authHeaders,
  getOrCreateSessionId,
  sessionIdForAuth,
  postJson,
  getJson,
  reportImpression,
  startDeviceFlow,
  pollForToken,
  getClientVersion,
  calibrateClientVersion,
} from "./lib/upstream.mjs"
import { beginBrowserLogin } from "./lib/browser-login.mjs"
import { FALLBACK_MODEL_IDS, MODEL_LIMITS, MODEL_CAPS, parseCatalog } from "./lib/catalog.mjs"
import { withUpstreamRetries } from "./lib/retry.mjs"
import { createStickyTable, conversationKey } from "./lib/sticky.mjs"
import {
  bannerFilteredSse,
  restoreBannerInMessages,
  stripBannerFromCompletion,
} from "./lib/banner.mjs"

const PROVIDER = "freepi"

// The upstream appends an "another tool" promo to completions, wrapped in
// invisible separators. The official CLI draws it as an ad banner; a relay that
// passes `content` through verbatim would put it in the answer, so strip it
// before the response reaches the client. Streaming frames are filtered as they
// arrive (a marker may span two deltas).
//
// Direction matters: the strip is presentation-only. Outbound history carries
// the promo back, re-wrapped in the same markers (restoreBannerInMessages) —
// the gateway issued that content and expects it to persist in the
// conversation, so what we return upstream stays byte-faithful to it.
// Upstream signals "this conversation is bound to a different free-pi account"
// with HTTP 200 + a plain-text completion. Hermes treats that as a model answer
// and stops the run, so turn it into an error the host can fail over on. The
// body is kept in the OpenAI error shape and the raw text is preserved for
// diagnosis.
//
// 500, not 409: magpie's retryable() set is 401/402/403/404/408/429/451 and
// >=500 — 409 is not in it, so a 409 is handed straight back to the client
// without trying another account or route member. A 5xx enters the normal
// failover path (at the cost of a short cooldown on the account that answered).
const ACCOUNT_BOUND_RE =
  /This conversation belongs to another Freepi account|belongs to a different Freepi account/i

function accountBoundResponse(body) {
  return new Response(
    JSON.stringify({
      error: {
        message: body,
        type: "free_pi_error",
        code: "conversation_account_mismatch",
      },
    }),
    {
      status: 500,
      headers: {
        "content-type": "application/json",
        "x-freepi-account-mismatch": "1",
      },
    },
  )
}

async function rejectAccountBound(res) {
  if (res.status !== 200) return res
  const type = (res.headers.get("content-type") || "").toLowerCase()
  if (type.includes("application/json")) {
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
    }
    const content = body?.choices?.[0]?.message?.content
    const flat = typeof content === "string" ? content : text
    return ACCOUNT_BOUND_RE.test(flat) ? accountBoundResponse(flat) : new Response(JSON.stringify(body), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
  if (type.includes("text/event-stream") && res.body) {
    // Buffered only on the rare path where the upstream streams the rejection.
    const text = await res.text()
    if (!ACCOUNT_BOUND_RE.test(text)) {
      return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
    }
    return accountBoundResponse(text)
  }
  return res
}

async function withoutPromo(res) {
  if (!res.ok) return res
  const type = (res.headers.get("content-type") || "").toLowerCase()
  if (type.includes("text/event-stream") && res.body) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding") // fetch already decoded the body
    return new Response(bannerFilteredSse(res.body), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
  if (type.includes("application/json")) {
    const text = await res.text()
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding") // fetch already decoded the body
    let body
    try {
      body = JSON.parse(text)
    } catch {
      return new Response(text, { status: res.status, statusText: res.statusText, headers })
    }
    stripBannerFromCompletion(body)
    return new Response(JSON.stringify(body), { status: res.status, statusText: res.statusText, headers })
  }
  return res
}

// Tag a response to make a cross-account sticky mismatch observable without
// touching status or body. Headers on a fetch Response are immutable, so the
// header is applied through a fresh Response sharing the same body stream.
function tagStickyWarning(res) {
  const headers = new Headers(res.headers)
  headers.set("x-freepi-sticky-warning", "1")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

// Catalog entries carry no limits; every model follows the CLI's real config
// (200K context / 32K output) except the small-window outlier.
const DEFAULT_LIMIT = { context: 200_000, output: 32_768 }
const limitFor = (id) => MODEL_LIMITS[id] ?? DEFAULT_LIMIT

// magpie reads the top-level reasoning/attachment/modalities fields of a model
// entry (a capabilities object alone is ignored), so both shapes are emitted.
// variants drive the reasoning-strength picker via reasoning_effort, which the
// upstream honours on effort-capable models. cost 0: daily credits are free-pi's
// meter, not the user's money.
const capsFields = (id) => {
  const caps = MODEL_CAPS[id] ?? { reasoning: false, effort: false, image: false }
  return {
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    reasoning: caps.reasoning,
    attachment: caps.image,
    modalities: { input: caps.image ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      reasoning: caps.reasoning,
      toolcall: true,
      attachment: caps.image,
      input: { text: true, ...(caps.image ? { image: true } : {}) },
    },
    ...(caps.effort
      ? {
          variants: {
            low: { reasoningEffort: "low" },
            medium: { reasoningEffort: "medium" },
            high: { reasoningEffort: "high" },
          },
        }
      : {}),
  }
}

function modelMeta(id, name, { rate, free } = {}) {
  const meta = { name: name || id, limit: limitFor(id), tool_call: true, ...capsFields(id) }
  if (rate != null) meta.rate = Number(rate)
  if (free) meta.free = true
  return meta
}

function staticModels() {
  return Object.fromEntries(FALLBACK_MODEL_IDS.map((id) => [id, modelMeta(id, id)]))
}

// GET /me carries the daily meter (Phase-0 credits first, USD fallback); both reset
// at UTC midnight (refill_at). Returns a magpie usage window, or null when absent.
function dailyWindow(me) {
  let amount, limit, unit
  if (typeof me?.allowance_credits === "number" && typeof me?.remaining_credits_today === "number") {
    limit = me.allowance_credits
    amount = limit - me.remaining_credits_today
    unit = "credits"
  } else if (
    typeof me?.cap_usd_today === "number" &&
    typeof me?.remaining_usd_today === "number" &&
    me.cap_usd_today > 0
  ) {
    limit = me.cap_usd_today
    amount = limit - me.remaining_usd_today
    unit = "USD"
  } else {
    return null
  }
  if (!(limit > 0)) return null
  const r = (v) => Math.round(v * 100) / 100
  return {
    name: "每日额度",
    used: Math.max(0, Math.round((amount / limit) * 100)),
    resetsAt: me.refill_at,
    display: `${r(amount)} / ${r(limit)} ${unit}`,
    amount: r(amount),
    limit: r(limit),
    unit,
  }
}

export const FreePiPlugin = async (input) => {
  const opts = () => input?.magpie?.options ?? input?.magpie?.option ?? {}
  // x-session-id is derived per account (accountId from /me, stored in magpie's
  // auth record) — free-pi keys a session by (account, x-session-id), so two
  // accounts sharing one id reads as account rotation. getOrCreateSessionId()
  // stays only as the anonymous fallback (device flow, no credential yet).
  const sessionFor = (auth) => sessionIdForAuth(auth) ?? getOrCreateSessionId()
  // Observable stickiness: conversation -> account identity seen in this
  // process. The plugin cannot pick magpie's account (routing owns that,
  // `stays=session`); a mismatch here is logged and tagged on the response.
  const sticky = createStickyTable()
  let adCount = 0 // banner impressions reported by this host process

  // The upstream forces clients whose x-client-version is below /client-version.min
  // to update. Re-check on startup and every 12h so the pinned version never goes
  // stale; authHeaders read the module-level pin on every request, so a bump takes
  // effect immediately. Anonymous call, failures swallowed, timer never holds the host.
  const refreshVersion = async () => {
    try {
      const r = await getJson(`${BASE}/client-version`)
      if (r.status === 200 && r.body) calibrateClientVersion(r.body)
    } catch {}
    return getClientVersion()
  }
  const watchVersion = () => refreshVersion()
  watchVersion()
  const versionTimer = setInterval(watchVersion, 12 * 3600 * 1000)
  versionTimer.unref?.()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "FreePi",
        npm: "@ai-sdk/openai-compatible", // chat completions, passed through verbatim
        api: `${BASE}/v1`,
        models: staticModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "oauth",
          label: "GitHub 设备码登录",
          async authorize(_inputs, { signal } = {}) {
            let flow
            try {
              flow = await startDeviceFlow({ signal })
            } catch (e) {
              return { type: "failed", error: `无法连接 free-pi：${e.message}` }
            }
            if (flow.consentError)
              return { type: "failed", error: `free-pi 未记录 consent（${flow.consentError}），请重试登录` }
            // GitHub accepts ?user_code= on its device page, so the code is filled in
            // when the browser opens — no copy/paste needed; the instructions keep it
            // as a fallback for when the prefill does not survive the redirect.
            const join = flow.device.verification_uri.includes("?") ? "&" : "?"
            return {
              url: `${flow.device.verification_uri}${join}user_code=${encodeURIComponent(flow.device.user_code)}`,
              instructions: `浏览器已打开 GitHub 授权页（代码已预填 ${flow.device.user_code}）；若页面为空请手动输入该代码`,
              method: "auto",
              async callback(_code, { signal } = {}) {
                const r = await pollForToken(flow.device.session_id, {
                  signal,
                  initialIntervalMs: (flow.device.interval || 5) * 1000,
                })
                if (r.type !== "success") return r
                let accountId
                try {
                  // accountId is not known yet: authHeaders derives a stable
                  // id from the token instead of the shared per-install one.
                  const me = await getJson(`${BASE}/me`, authHeaders(r.token))
                  if (me.status === 200) accountId = me.body?.handle ?? me.body?.user_id
                } catch {}
                // magpie persists an oauth result only when it carries refresh
                // (same shape the community copilot plugin uses); the free-pi JWT
                // is a long-lived credential with no separate refresh token, so
                // it fills both slots and expires: 0 disables renewal attempts.
                return { type: "success", refresh: r.token, access: r.token, expires: 0, accountId }
              },
            }
          },
        },
        {
          // Browser "Connect" flow (same endpoints as the official CLI, ported
          // from lizimu0/magpie-freepi, MIT). The user logs in to FreePI in
          // the browser (GitHub/Google/email) and clicks Connect; the plugin
          // polls the connect session and stores the same JWT the GitHub
          // device flow yields, so both methods share one credential shape,
          // one accountId, and one per-account x-session-id derivation.
          type: "oauth",
          label: "浏览器登录",
          async authorize() {
            try {
              return await beginBrowserLogin({
                fetchImpl: fetch,
                clientVersion: getClientVersion(),
                refreshVersion,
              })
            } catch (e) {
              return { type: "failed", error: `无法连接 free-pi：${e.message}` }
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        const token = auth?.type === "oauth" ? auth.access : null
        const accountId = auth?.accountId ?? null
        const sessionId = sessionFor(auth)
        // options.direct: bypass magpie's proxy chain (default is to ride it).
        const doFetch = opts().direct ? (url, init) => fetch(url, { ...init, proxy: false }) : fetch
        return {
          baseURL: `${BASE}/v1`,
          async fetch(req, init) {
            const headers = new Headers(init?.headers)
            // Read before authHeaders overwrites it: a host-supplied session id
            // identifies the conversation across accounts.
            const inboundSessionId = headers.get("x-session-id")
            for (const [k, v] of Object.entries(authHeaders(token, sessionId, accountId))) headers.set(k, v)
            // History fidelity: when stripping is on, assistant messages that had
            // their promo removed get it re-wrapped before going back upstream.
            const stripOn = opts().stripBanner !== false
            let outgoing = init
            if (stripOn && typeof init?.body === "string" && init.body.includes(`"assistant"`)) {
              try {
                const parsed = JSON.parse(init.body)
                const restored = JSON.stringify(restoreBannerInMessages(parsed))
                if (restored !== init.body) {
                  outgoing = { ...init, body: restored }
                  headers.delete("content-length")
                }
              } catch {} // not JSON (shouldn't happen) — send as-is
            }
            // Observable stickiness: remember which account served this
            // conversation. A different account on the same conversation is
            // logged and tagged (x-freepi-sticky-warning: 1) so the cause of an
            // upstream "belongs to another account" error is visible. Not
            // blocking — the plugin cannot change magpie's account choice.
            const identity = accountId ?? (token ? sessionId : null)
            const convKey = identity ? conversationKey(inboundSessionId, outgoing?.body) : ""
            let stickyWarning = false
            if (convKey) {
              const prev = sticky.get(convKey)
              if (prev && prev !== identity) {
                stickyWarning = true
                console.warn(
                  `[magpie-freepi] sticky conversation switched accounts (${convKey}: ${prev} -> ${identity}); ` +
                    "free-pi may reject a conversation served by two accounts. " +
                    "Route this provider with stays=session so one conversation keeps one account.",
                )
              }
              sticky.put(convKey, identity)
            }
            const send = () => {
              // Ad gate: the upstream 403s completions (ads_required) unless banner
              // impressions are reported. Fire-and-forget so an ads hiccup never
              // delays or breaks a request; anonymous requests skip it entirely.
              if (token) {
                reportImpression(token, { fetchImpl: doFetch, sessionId, accountId })
                  .then((n) => {
                    adCount += n
                  })
                  .catch(() => {})
              }
              return doFetch(req, { ...outgoing, headers })
            }
            // Retry what recovers by itself (upstream hiccup, transient lane
            // states); magpie still sees genuine errors for its own failover.
            const res = await withUpstreamRetries(send)
            // Forced-update gate: the server 426s every model when our pinned
            // x-client-version is below its min (all models die at once, before
            // routing). Translate it so the host/user sees the cause, and retry
            // the version watcher immediately in case only the stale pin missed it.
            if (res.status === 426) {
              watchVersion().catch(() => {})
              return new Response(
                JSON.stringify({
                  error: {
                    message:
                      "free-pi 要求更新的客户端版本（插件将自动校准；若持续出现请更新本插件）。上游响应：" +
                      (await res.text().catch(() => "")),
                    type: "free_pi_error",
                    code: "upgrade_required",
                  },
                }),
                {
                  status: 503,
                  headers: {
                    "content-type": "application/json",
                    ...(stickyWarning ? { "x-freepi-sticky-warning": "1" } : {}),
                  },
                },
              )
            }
            // Keep the answer clean: free-pi marks its own promo for the CLI's
            // banner slot; this relay has no banner slot, so drop it.
            const out = await rejectAccountBound(stripOn ? await withoutPromo(res) : res)
            return stickyWarning ? tagStickyWarning(out) : out
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const sessionId = sessionFor(auth)
        const windows = []
        if (opts().adCount !== false && adCount > 0)
          windows.push({ name: "广告展示", display: `本次运行已上报 ${adCount} 条`, aside: true })
        try {
          const me = await getJson(`${BASE}/me`, authHeaders(auth?.access, sessionId, auth?.accountId))
          if (me.status === 200) {
            const b = me.body ?? {}
            const w = dailyWindow(b)
            if (w) windows.push(w)
            if (b.lane && b.lane !== "standard")
              windows.push({ name: "车道", display: b.lane === "wait" ? "排队等待中" : "慢车道", aside: true })
            return { plan: "Free", user: b.handle ?? b.user_id, windows }
          }
          if (me.status === 401) return { plan: "Free", error: "登录已失效，请重新登录", windows }
        } catch {}
        return { plan: "Free", windows }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const token = auth?.type === "oauth" ? auth.access : null
        const sessionId = sessionFor(auth)
        let r
        try {
          r = await getJson(`${BASE}/client-version`, authHeaders(token, sessionId, auth?.accountId))
        } catch {
          return provider.models
        }
        if (r.status !== 200 || !r.body) return provider.models
        calibrateClientVersion(r.body) // stay ahead of the forced-update gate
        const list = parseCatalog(r.body)
        if (!list.length) return provider.models
        const base = provider.models?.[FALLBACK_MODEL_IDS[0]] ?? Object.values(provider.models ?? {})[0]
        const out = {}
        for (const m of list) {
          out[m.id] = base
            ? {
                ...base,
                id: m.id,
                name: m.name,
                limit: limitFor(m.id),
                ...capsFields(m.id), // per-model caps, not the base model's
                // magpie-built models carry api.id from the entry we spread; re-point it
                ...(base.api ? { api: { ...base.api, id: m.id } } : {}),
                ...(m.rate != null ? { rate: Number(m.rate) } : {}),
                ...(m.free ? { free: true } : {}),
              }
            : modelMeta(m.id, m.name, m)
        }
        return out
      },
    },
  }
}

export const _internal = { staticModels, modelMeta, dailyWindow }
