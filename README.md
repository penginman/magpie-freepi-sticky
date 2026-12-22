# magpie-freepi

English · [简体中文](README.zh.md)

A [magpie](https://usemagpie.ai) provider plugin for [free-pi](https://freepi.ai) (`api.freepi.ai`), the ad-supported free model gateway. Talks straight to the upstream — no local proxy, no extra process.

Unofficial; the protocol was reverse-engineered from free-pi-cli (same shape as [FreePi2API](https://github.com/ErfanBagheri404/FreePi2API)).

## Features

- **Direct upstream**: credentials live in magpie's `plugin-auth.json` (mode 600); requests ride magpie's proxy chain for this provider (switchable to direct via options).
- **Two sign-in methods**: GitHub device-code sign-in (click login in the app, enter the code in your browser) or **browser login** — the app opens FreePI's Connect page, you sign in with GitHub/Google/email and click Connect (flow ported from [lizimu0/magpie-freepi](https://github.com/lizimu0/magpie-freepi), MIT). Both store the same credential and work side by side.
- **Live model catalog** (26 available models at the moment) with free/usage-rate badges from the upstream, falling back to a built-in static list when unreachable.
- **Capability flags**: reasoning and image-input support are marked per model (curated from upstream specs and verified live), and effort-capable models expose a low/medium/high reasoning-strength picker.
- **Real daily quota**: the account card shows free-pi's daily credits and its UTC-midnight reset, so routing can weigh the account.
- **Automatic ad impressions**: free-pi only serves completions when the client reports banner impressions; the plugin fetches one banner and reports the impression before each request (never clicks, never blocks, failures are swallowed). The count is visible on the account card.

## Install

```sh
magpie plugin add magpie-freepi-auth              # from npm
magpie plugin add github:aqiu817/magpie-freepi    # or from GitHub, or a local folder path
magpie plugin login freepi                        # finish the GitHub device flow in your browser
magpie provider test freepi
```

In the app: Plugins → Add → enter the package name / repo / path → sign in on the freepi row.

## Sign-in

Two login methods are offered for the `freepi` provider:

| Method | How to trigger | What you do |
|---|---|---|
| **GitHub 设备码登录** (GitHub device flow) | `magpie plugin login freepi`, or the login button on the freepi row, choose this method | Browser opens GitHub's device page with the code prefilled; authorize there |
| **浏览器登录** (browser login) | same login entry point, choose 浏览器登录 | Magpie opens FreePI's `https://freepi.ai/connect?...` page (check the confirm code shown in the instructions); sign in with GitHub, Google or email and click **Connect**. The plugin polls the connect session until it completes or expires (~30 min) — no copy/paste, no local callback port, no extra dependency |

Both methods end with the same FreePI JWT, the same `accountId` (handle from `/me`), and the same per-account `x-session-id` derivation, so routing/sticky behaviour is identical either way. The credential is persisted only by magpie in its own `plugin-auth.json` (mode 600); this plugin never writes it elsewhere and never logs it. Logging in again with either method replaces the stored credential for the provider.

## Models

Check the live list in magpie's model picker. **Every model consumes the daily credits allowance at its usage rate** — the former free-unlimited promotion has ended. The upstream name carries the rate and the plugin converts it to a badge:

- `deepseek-v4-flash` / `particle` (~1x) are the cheapest everyday picks, `glm-5.3-flash` ~1.5x, `solar-pro-4` ~0.6x
- Premium models run 2–60x (`claude-haiku-5.5` 2x, `deepseek-v4-pro` 18x, uncensored/abliterated fine-tunes 20–60x), and `deepseek-v4.1-flash-1017-ultrafast` burns ~295x — watch the badge before selecting
- Occasional free promotions (🔥 Free Unlimited) still appear from time to time; when one is active the plugin flags those models as free automatically

Your remaining daily credits (the allowance is set by free-pi — 4,000/day at the time of writing, down from 15,000 earlier in November; resets at UTC midnight) show on the account card and in `magpie quota`.

Context/output limits come from [models.dev](https://models.dev) (matched via the upstream `stats_id`): most models are ~1M context; unmatched entries default to 128k/16k. The upstream may still cap per request.

## Options

Set as JSON under Plugins → Installed → freepi options (or `magpie plugin options freepi '{"direct":true}'`):

| Option | Default | Description |
|---|---|---|
| `direct` | `false` | Bypass magpie's proxy chain and hit the upstream directly |
| `adCount` | `true` | Show an aside window with this run's reported impression count (never used by routing) |
| `stripBanner` | `true` | Drop the upstream's "Using free-pi from another tool?" promo (wrapped in U+2063/U+2060) from completions; the official CLI shows it in its ad banner, a relay would otherwise leak it into the answer. Presentation-only: assistant history sent back upstream is re-wrapped with the exact original markers, so the conversation stays byte-faithful to what the gateway issued |

## Sticky account session

free-pi identifies a session by the pair **(account sub, `x-session-id`)**. Earlier versions of this plugin derived one `x-session-id` per installation and sent it for every account, so once two accounts existed the upstream saw the same session id under two accounts and rejected the request with *"This conversation belongs to another Freepi account. Sharing or rotating accounts isn't allowed; use one account per person."*

The fix has two parts (same approach as [freepi-bridge](https://github.com/ftuizi/freepi-bridge)):

1. **Per-account `x-session-id`**: `sessionIDForAccount(accountId, host)` derives a stable id from `sha256("magpie-freepi-sticky|<hostname>|<accountId>")` (first 16 bytes, rendered as a UUID v4 shape) — the same for an account across restarts, different for every account, and using this plugin's own prefix so it never collides with the bridge's id. `accountId` comes from `/me` at login and is stored by magpie in the auth record. While the account id is still unknown (the `/me` call inside the OAuth callback) or for a legacy key-based account, the id is derived from the token instead; the per-install id in `~/.magpie-freepi/session-id` is kept only for the anonymous device-flow stage.
2. **Sticky conversation → account**: the plugin cannot choose which account magpie routes a request to — it only receives the auth magpie hands it. Real stickiness is a routing concern: use a magpie route group with `stays=session` (the `cap` group is already `order/stays session`) so one conversation always stays on one account. What the plugin does do is make a mismatch observable: it keeps a 30-minute (max 4096 entries) `conversation key → account` table (key from an inbound `x-session-id` header, otherwise the hash of the first 3 messages' role + content). If the same conversation is served by a different account, it logs a warning and adds `x-freepi-sticky-warning: 1` to the response (non-blocking, body untouched).

**Boundary**: this exists so one conversation legitimately belongs to one account, matching the upstream's "one account per conversation" expectation. It is not identity spoofing, not a way to evade risk-control/ban detection, and not account rotation — if you are looking to keep rotating accounts to dodge limits, this plugin does not do that.

### Account-mismatch answers become errors

When free-pi answers HTTP 200 with the plain-text body *"This conversation belongs to another Freepi account…"*, the host would normally treat it as a model answer and stop the run. The plugin rewrites exactly that answer into **HTTP 500** with `{"error":{"code":"conversation_account_mismatch"}}` plus the `x-freepi-account-mismatch: 1` header, so magpie/Hermes can fail over or retry instead of ending the turn. Every other 200 response passes through untouched.

**Why 500 and not 409**: magpie's `retryable()` set is `401,402,403,404,408,429,451` and `>=500`; **409 is not in it**. A 409 is therefore handed straight back to the client — magpie neither tries the provider's next account nor the group's next route member, and the run stops there. A 5xx lands in the normal failover path, so the request moves on to another account or channel. The cost is that the answering account gets a short cooldown (a 500 is classified as a generic failure), which is acceptable: the conversation is bound to that account anyway, so it cannot serve this conversation. Use the `x-freepi-account-mismatch: 1` header (or the `conversation_account_mismatch` error code) to tell this case apart from a real upstream 5xx.

## Disclaimer

- **Unofficial**: not affiliated with free-pi; the protocol is reverse-engineered and consent/version/ad endpoints may change and break at any time.
- **Ads**: free-pi pays for inference with ad revenue. The plugin mirrors what headless proxies do — report banner impressions automatically (impressions only, never clicks). Use the official CLI if you'd rather support the service with real browsing.
- **Data**: the upstream marks `muse-spark-1.3-contributor` as training on your data (free-pi + Meta), and sign-in requires consenting to sessions possibly being used for training.
- **Quota**: rated models consume daily credits per the upstream's rules; exhausted credits fall back to a slower lane or a wait.
- Personal use only.

## Development

```sh
node --test
```

```
index.mjs            # entry: FreePiPlugin (the only plugin export) + _internal
lib/upstream.mjs     # upstream contract: constants/version pin/headers/device flow/ad gate
lib/browser-login.mjs # FreePI browser "Connect" login (ported from lizimu0/magpie-freepi, MIT)
lib/sticky.mjs       # observable conversation -> account table + conversation key
lib/catalog.mjs      # static model table + catalog parsing + models.dev limits
test/                # node:test with mocked fetch, no real network
```

## License

Apache-2.0
