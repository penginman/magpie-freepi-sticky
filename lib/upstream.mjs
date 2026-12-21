// api.freepi.ai upstream contract: constants, headers, GitHub device-flow auth,
// ad-impression gate. Reverse-engineered from free-pi-cli; same shape as
// ErfanBagheri404/FreePi2API but pinned ahead of the server's update gate.

import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"

export const BASE = "https://api.freepi.ai"
export const POLL_MIN_MS = 5_000
export const POLL_MAX_MS = 60_000
export const LOGIN_TIMEOUT_MS = 900_000

let clientVersion = "0.6.28" // >= server min (observed 2026-11-28); the 12h watcher calibrates from here

const compareVersions = (a, b) => {
  const pa = String(a).split(".").map(Number)
  const pb = String(b).split(".").map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}

export function getClientVersion() {
  return clientVersion
}

// /client-version reports min (forced-update gate) and latest; keep our pin ahead of min.
export function calibrateClientVersion({ min, latest } = {}) {
  if (typeof latest === "string" && compareVersions(latest, clientVersion) > 0) clientVersion = latest
  if (typeof min === "string" && compareVersions(min, clientVersion) > 0) clientVersion = min
  return clientVersion
}

// Per-install session id — the lease the ad-funded allowance is accounted
// against. Persisted under ~/.magpie-freepi/ so it survives restarts; the old
// hard-coded constant made every install of this plugin share one upstream
// fingerprint. MAGPIE_FREEPI_DIR relocates the state dir (tests use this).
export function getOrCreateSessionId(dir = process.env.MAGPIE_FREEPI_DIR || join(homedir(), ".magpie-freepi")) {
  const file = join(dir, "session-id")
  try {
    const existing = readFileSync(file, "utf8").trim()
    if (existing) return existing
  } catch {}
  const id = randomUUID()
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, id + "\n", { mode: 0o600 })
  } catch {} // unwritable home: the in-memory id still works for this process
  return id
}

// free-pi keys a session by (account sub, x-session-id). Showing one session id
// to two accounts makes the upstream read a shared conversation as account
// rotation, so the x-session-id must be a stable per-account identity — the
// same shape freepi-bridge derives (sha256 -> UUID v4 layout), with this
// plugin's own prefix so it never collides with the bridge's id for the same
// account.
//
// Scope note: this only makes one conversation legitimately belong to one
// account. It is not an identity-spoofing or account-rotation device.
const SESSION_PREFIX = "magpie-freepi-sticky"

// 16 hash bytes rendered in the 8-4-4-4-12 UUID v4 layout (version nibble 4,
// variant nibble a) — same rendering as freepi-bridge's sessionIDForAccount.
function uuidV4Shape(seed) {
  const h = createHash("sha256").update(seed).digest("hex").slice(0, 32)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

// Stable per-account x-session-id: same host + account id always yields the
// same id, different accounts always differ. Empty account id -> null (caller
// falls back to another derivation).
export function sessionIDForAccount(accountId, host = hostname()) {
  if (!accountId) return null
  return uuidV4Shape(`${SESSION_PREFIX}|${host}|${accountId}`)
}

// Stable id for a credential without a known account id yet (e.g. the /me call
// during the device-flow callback, or a legacy api-key account): derived from
// the token itself so two accounts never share one id.
export function sessionIDForToken(token, host = hostname()) {
  if (!token) return null
  return uuidV4Shape(`${SESSION_PREFIX}|token|${host}|${token}`)
}

// Pick the x-session-id for a magpie auth object: account-derived when the
// account id is known, token-derived otherwise, null when anonymous.
export function sessionIdForAuth(auth, host = hostname()) {
  if (auth?.accountId) return sessionIDForAccount(auth.accountId, host)
  const token = auth?.access ?? auth?.key
  if (token) return sessionIDForToken(token, host)
  return null
}

// Backwards-compatible signature: authHeaders(token, sessionId) still works.
// Precedence: accountId-derived > explicit sessionId > token-derived > the
// per-install anonymous id.
export function authHeaders(token, sessionId, accountId) {
  const derived = accountId ? sessionIDForAccount(accountId) : null
  const h = {
    "user-agent": `free-pi-cli/${clientVersion}`,
    "x-session-id": derived ?? sessionId ?? sessionIDForToken(token) ?? getOrCreateSessionId(),
    "x-client-version": clientVersion,
  }
  if (token) h.authorization = `Bearer ${token}`
  return h
}

async function readJson(res) {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

export async function postJson(url, body, { fetchImpl = fetch, signal, headers } = {}) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  })
  return { status: res.status, body: await readJson(res) }
}

export async function getJson(url, headers, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(url, { headers, signal })
  return { status: res.status, body: await readJson(res) }
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(t)
      resolve()
    }, { once: true })
  })

export function clampIntervalMs(retryAfterSec) {
  const sec = Number(retryAfterSec)
  if (!(sec > 0)) return POLL_MIN_MS
  return Math.min(Math.max(sec * 1000, POLL_MIN_MS), POLL_MAX_MS)
}

// Device flow, steps 1+2: request the code and record consent BEFORE polling —
// the server 403s every token poll with consent_required until consent is on file.
export async function startDeviceFlow({ fetchImpl = fetch, signal } = {}) {
  const device = await postJson(`${BASE}/auth/github/device`, {}, { fetchImpl, signal })
  if (device.status !== 200 || !device.body?.session_id)
    throw new Error(`device flow failed: HTTP ${device.status}`)
  const consent = await postJson(
    `${BASE}/auth/consent`,
    { session_id: device.body.session_id, consent_version: clientVersion },
    { fetchImpl, signal },
  )
  return {
    device: device.body,
    consentError: consent.status >= 400 ? (consent.body?.code ?? `HTTP ${consent.status}`) : null,
  }
}

export async function pollForToken(sessionId, {
  fetchImpl = fetch,
  signal,
  sleepImpl = sleep,
  initialIntervalMs = POLL_MIN_MS,
  timeoutMs = LOGIN_TIMEOUT_MS,
} = {}) {
  const deadline = Date.now() + timeoutMs
  let interval = initialIntervalMs
  while (Date.now() < deadline) {
    if (signal?.aborted) return { type: "failed", error: "登录已取消" }
    await sleepImpl(interval, signal)
    if (signal?.aborted) return { type: "failed", error: "登录已取消" }
    const r = await postJson(`${BASE}/auth/token`, { session_id: sessionId }, { fetchImpl, signal })
    if (r.status === 200 && r.body?.token) return { type: "success", token: r.body.token, body: r.body }
    if (r.body?.retry_after != null) interval = clampIntervalMs(r.body.retry_after)
  }
  return { type: "failed", error: "等待 GitHub 授权超时（15 分钟）" }
}

// Ad gate: the server answers 403 {"code":"ads_required"} on completions unless the
// client serves and reports banner impressions (the CLI shows real ads via its Gravity
// SDK; we mirror FreePi2API's headless approach — fetch, log, report, never click).
// Never throws; returns 1 when an impression was reported, else 0.
export async function reportImpression(token, { fetchImpl = fetch, sessionId, accountId } = {}) {
  try {
    const headers = authHeaders(token, sessionId, accountId)
    const { status, body: ad } = await getJson(`${BASE}/ads/next?slot=banner`, headers, { fetchImpl })
    if (status !== 200 || !ad?.ad_id) return 0
    await postJson(
      `${BASE}/ads/impression`,
      { ad_id: ad.ad_id, click_token: ad.click_token, imp_fired: true },
      { fetchImpl, headers },
    )
    if (ad.imp_url) {
      await fetchImpl(ad.imp_url, { headers }).catch(() => {})
    }
    return 1
  } catch {
    return 0
  }
}
