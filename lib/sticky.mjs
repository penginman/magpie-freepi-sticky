// Observable sticky table: conversation key -> account identity.
//
// The plugin cannot choose which account magpie routes a request to — it only
// receives the auth getAuth() hands it. Real stickiness (one conversation
// stays on one account) is a routing concern owned by magpie (e.g. a route
// group with `stays=session`). What the plugin can do is watch: if the same
// conversation is seen under two different accounts within the TTL, log a
// warning and tag the response with `x-freepi-sticky-warning: 1` so the
// condition is visible instead of silently surfacing as an upstream
// "conversation belongs to another account" error. It never blocks a request.
//
// TTL and cap mirror freepi-bridge's stickTable (30 min, 4096 entries, pruned
// opportunistically).

import { createHash } from "node:crypto"

export const STICKY_TTL_MS = 30 * 60 * 1000
export const STICKY_MAX = 4096

export function createStickyTable({ ttlMs = STICKY_TTL_MS, max = STICKY_MAX, now = Date.now } = {}) {
  const m = new Map() // key -> { account, at }

  const get = (key) => {
    if (!key) return null
    const e = m.get(key)
    if (!e) return null
    if (now() - e.at > ttlMs) {
      m.delete(key)
      return null
    }
    return e.account
  }

  const put = (key, account) => {
    if (!key || !account) return
    if (m.size >= max && !m.has(key)) {
      for (const [k, v] of m) {
        if (now() - v.at > ttlMs) m.delete(k)
      }
      // still full of fresh entries: drop the oldest insertion (Map keeps order)
      while (m.size >= max) m.delete(m.keys().next().value)
    }
    m.set(key, { account, at: now() })
  }

  return { get, put, size: () => m.size }
}

// Identify "which conversation is this". An inbound x-session-id header wins;
// otherwise the opening messages stand in (they stay stable for the whole
// thread, so a conversation keeps one key while it grows). Mirrors
// freepi-bridge's conversationKey: role + content of the first 3 messages.
export function conversationKey(sessionIdHeader, bodyText) {
  if (sessionIdHeader) return "sid:" + sessionIdHeader
  if (typeof bodyText !== "string" || !bodyText) return ""
  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return ""
  }
  const messages = parsed?.messages
  if (!Array.isArray(messages) || messages.length === 0) return ""
  const h = createHash("sha256")
  for (const msg of messages.slice(0, 3)) {
    h.update(String(msg?.role ?? ""))
    const content = msg?.content
    h.update(typeof content === "string" ? content : JSON.stringify(content ?? ""))
  }
  return "conv:" + h.digest("hex").slice(0, 24)
}
