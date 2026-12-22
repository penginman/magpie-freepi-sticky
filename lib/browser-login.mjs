// FreePI browser login ("Connect" flow).
//
// Ported from lizimu0/magpie-freepi (MIT License, Copyright (c) 2026
// magpie-freepi contributors) — lib/login.mjs `beginBrowserLogin` /
// `pollToken` / `accountFromToken`. Only the sign-in flow was taken; it uses
// the same upstream endpoints as the official free-pi CLI:
//
//   POST {base}/auth/connect/start   header x-freepi-signin-exp: 1
//        body { consent_version: "4", client: { os, cli_version } }
//        -> { session_id, poll_secret, connect_url, confirm_code,
//             interval, expires_in }
//   POST {base}/auth/connect/poll
//        body { session_id, poll_secret, timezone, locale }
//        -> { token } once the user clicked Connect, or a pending/denied/
//           expired/slow_down status while waiting.
//
// The credential is the same free-pi JWT the GitHub device flow returns, so
// the oauth result keeps this plugin's existing shape ({ type, refresh,
// access, expires, accountId }) — magpie only persists an oauth credential
// that carries `refresh`, and the account id from /me is what the per-account
// x-session-id derivation keys on. No token or secret is ever logged.

import { BASE, authHeaders, getJson } from "./upstream.mjs"

export const CONSENT_VERSION = "4"
export const CONNECT_POLL_TIMEOUT_MS = 120_000
const TRANSIENT_LIMIT = 6

const defaultSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })

function combinedSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === "function") return AbortSignal.any([timeout, signal])
  return signal
}

// Device identity report the connect poll carries (timezone/locale only —
// no secrets, same fields the upstream client sends).
export function deviceReport() {
  try {
    const info = Intl.DateTimeFormat().resolvedOptions()
    return {
      ...(info.timeZone ? { timezone: info.timeZone } : {}),
      ...(info.locale ? { locale: info.locale } : {}),
    }
  } catch {
    return {}
  }
}

// Only an https URL with no embedded credentials is opened by the host.
export function httpsUrl(value) {
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  if (!trimmed) return ""
  try {
    const url = new URL(trimmed)
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return ""
    return trimmed
  } catch {
    return ""
  }
}

function errorCode(body) {
  if (!body || typeof body !== "object") return ""
  const code = body.code || body.error?.code || body.error?.type || (typeof body.error === "string" ? body.error : "")
  return typeof code === "string" ? code : ""
}

function parseRetryAfterMs(raw, now) {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed)
    return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : undefined
  }
  const dateMs = Date.parse(trimmed)
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - now()) : undefined
}

async function postConnect(fetchImpl, url, body, { headers = {}, timeoutMs = 15_000, signal } = {}) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: combinedSignal(timeoutMs, signal),
  })
  const text = await res.text().catch(() => "")
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {}
  return { status: res.status, ok: res.ok, headers: res.headers, body: parsed }
}

const normalizeBase = (base) => String(base || BASE).trim().replace(/\/+$/, "")

async function startConnect(fetchImpl, base, cliVersion) {
  return postConnect(
    fetchImpl,
    `${base}/auth/connect/start`,
    {
      consent_version: CONSENT_VERSION,
      client: { os: process.platform, cli_version: cliVersion },
    },
    { headers: { "x-freepi-signin-exp": "1" } },
  )
}

// Validate the JWT with /me and read the account id (handle, else user_id) —
// the same identity the GitHub device flow stores as accountId.
async function accountFromToken({ fetchImpl, base, token, signal }) {
  let r
  try {
    r = await getJson(`${base}/me`, authHeaders(token), { fetchImpl, signal })
  } catch {
    return { type: "failed", error: "连不上 FreePI，无法验证登录状态" }
  }
  if (r.status === 401) return { type: "failed", error: "FreePI token 已失效，请重新登录" }
  if (r.status !== 200 || !r.body || typeof r.body !== "object" || Array.isArray(r.body))
    return { type: "failed", error: `FreePI 没有接受这个 token（HTTP ${r.status}）` }
  const handle =
    typeof r.body.handle === "string" && r.body.handle.trim() ? r.body.handle.trim() : undefined
  const uid =
    typeof r.body.user_id === "string" && r.body.user_id.trim() ? r.body.user_id.trim() : undefined
  return { type: "success", accountId: handle || uid, handle, uid }
}

async function pollConnectToken({
  fetchImpl,
  base,
  connect,
  interval,
  deadline,
  sleepImpl,
  now,
  signal,
}) {
  let transientFailures = 0
  let pollInterval = interval
  while (now() < deadline) {
    if (signal?.aborted) return { type: "failed", error: "浏览器登录已取消" }
    const remainingMs = Math.max(0, deadline - now())
    const requestTimeout = Math.min(CONNECT_POLL_TIMEOUT_MS, Math.max(1000, remainingMs))
    const startedAt = now()
    let res
    try {
      res = await postConnect(
        fetchImpl,
        `${base}/auth/connect/poll`,
        {
          session_id: connect.session_id,
          ...(connect.poll_secret ? { poll_secret: connect.poll_secret } : {}),
          ...deviceReport(),
        },
        { timeoutMs: requestTimeout, signal },
      )
    } catch {
      if (signal?.aborted) return { type: "failed", error: "浏览器登录已取消" }
      transientFailures += 1
      if (transientFailures >= TRANSIENT_LIMIT) return { type: "failed", error: "轮询 FreePI 登录时网络中断" }
      const backoffMs = Math.min(Math.max(pollInterval, 5) * 1000, Math.max(0, deadline - now()))
      await sleepImpl(backoffMs, signal)
      continue
    }

    const body = res.body ?? {}
    if (
      res.ok &&
      typeof body?.token === "string" &&
      body.token.trim() &&
      body?.status !== "pending"
    ) {
      return { token: body.token.trim() }
    }

    const code = errorCode(body)
    const status = typeof body?.status === "string" ? body.status.trim().toLowerCase() : ""
    if (res.status === 403 && code === "consent_required") {
      return { type: "failed", error: "FreePI 要求先同意使用条款" }
    }
    if (
      (res.status === 403 && code === "denied") ||
      code === "access_denied" ||
      status === "denied" ||
      status === "rejected"
    ) {
      return { type: "failed", error: "登录授权被拒绝" }
    }
    if (status === "cancelled" || status === "canceled") {
      return { type: "failed", error: "浏览器登录已取消" }
    }
    if (res.status === 410 || code === "expired" || code === "expired_token" || status === "expired") {
      return { type: "failed", error: "登录已过期，请重新打开浏览器登录" }
    }

    if (res.status >= 500) {
      transientFailures += 1
      if (transientFailures >= TRANSIENT_LIMIT) {
        return { type: "failed", error: `FreePI 登录服务暂时不可用（HTTP ${res.status}）` }
      }
      const backoffMs = Math.min(Math.max(pollInterval, 5) * 1000, Math.max(0, deadline - now()))
      await sleepImpl(backoffMs, signal)
      continue
    }

    transientFailures = 0

    if (code === "slow_down") {
      pollInterval = Math.min(pollInterval + 5, 60)
    } else if (
      res.status >= 400 &&
      res.status < 500 &&
      res.status !== 408 &&
      res.status !== 429 &&
      code !== "authorization_pending" &&
      status !== "pending"
    ) {
      return { type: "failed", error: `FreePI 登录状态异常（HTTP ${res.status}）` }
    }

    const elapsedMs = Math.max(0, now() - startedAt)
    const bodyRetrySec = Number(body?.retry_after)
    const headerRetryMs = parseRetryAfterMs(res.headers?.get?.("retry-after"), now)
    let waitMs
    if (body?.retry_after === 0 && elapsedMs >= 1000 && !headerRetryMs) {
      waitMs = 250
    } else {
      const bodyRetryMs = Number.isFinite(bodyRetrySec) && bodyRetrySec > 0 ? bodyRetrySec * 1000 : 0
      waitMs = Math.max(pollInterval * 1000, bodyRetryMs, headerRetryMs || 0)
    }
    const clampedWait = Math.min(waitMs, Math.max(0, deadline - now()))
    await sleepImpl(clampedWait, signal)
  }
  return { type: "failed", error: "登录已过期，请重新打开浏览器登录" }
}

// Start the browser sign-in: returns either { type: "failed", error } or a
// magpie oauth offer { url, instructions, method: "auto", callback }.
// `callback` accepts both magpie callback shapes: (code, { signal }) and the
// reference plugin's (signal).
export async function beginBrowserLogin({
  fetchImpl = fetch,
  base = BASE,
  sleepImpl = defaultSleep,
  now = Date.now,
  clientVersion = "",
  refreshVersion,
  signal,
} = {}) {
  const origin = normalizeBase(base)
  let activeVersion = clientVersion || "0.6.28"
  let started = await startConnect(fetchImpl, origin, activeVersion)
  if (started.status === 426 && typeof refreshVersion === "function") {
    const refreshed = await refreshVersion().catch(() => "")
    if (refreshed && refreshed !== activeVersion) {
      activeVersion = refreshed
      started = await startConnect(fetchImpl, origin, activeVersion)
    }
  }
  if (!started.ok) {
    return { type: "failed", error: `FreePI 浏览器登录失败（HTTP ${started.status}）` }
  }
  const connect = started.body
  const url = httpsUrl(connect?.connect_url)
  if (!connect?.session_id || !connect?.poll_secret || !url) {
    return { type: "failed", error: "FreePI 没有返回可用的登录链接" }
  }
  const rawInterval = Number(connect.interval)
  const interval =
    Number.isFinite(rawInterval) && rawInterval > 0 ? Math.min(Math.max(rawInterval, 1), 60) : 5
  const rawExpires = Number(connect.expires_in)
  const expiresIn =
    Number.isFinite(rawExpires) && rawExpires > 0 ? Math.min(rawExpires, 3600) : 1800
  const deadline = now() + expiresIn * 1000
  const code =
    typeof connect.confirm_code === "string" && connect.confirm_code.trim()
      ? `确认页面上的代码是 ${connect.confirm_code.trim()}，`
      : ""

  return {
    url,
    instructions: `浏览器会打开 FreePI 登录页。${code}然后用 GitHub、Google 或邮箱登录并点 Connect。`,
    method: "auto",
    async callback(codeOrSignal, opts) {
      const abortSignal =
        codeOrSignal instanceof AbortSignal ? codeOrSignal : opts?.signal instanceof AbortSignal ? opts.signal : undefined
      const token = await pollConnectToken({
        fetchImpl,
        base: origin,
        connect,
        interval,
        deadline,
        sleepImpl,
        now,
        signal: abortSignal,
      })
      if (token.type === "failed") return token
      const account = await accountFromToken({
        fetchImpl,
        base: origin,
        token: token.token,
        signal: abortSignal,
      })
      if (account.type !== "success") return account
      // Same shape as the GitHub device-flow callback result: magpie only
      // persists an oauth credential that carries `refresh`; the free-pi JWT
      // has no separate refresh token so it fills both slots and expires: 0
      // disables renewal attempts. The token itself is never logged.
      return {
        type: "success",
        refresh: token.token,
        access: token.token,
        expires: 0,
        accountId: account.accountId,
        metadata: { source: "browser", ...(account.handle ? { handle: account.handle } : {}) },
      }
    },
  }
}
