# Bulb chat — deployment and per-user architecture

Last updated: 2026-12-22

## What is running

| Piece | Where | What it does |
| --- | --- | --- |
| `bulb-router.service` | systemd, user `bulbbot`, `/srv/bulb-chat/router/router.mjs` | Owns the public Telegram bot token (`@BulbChatBot`), provisions an isolated container per Telegram user, and bridges Telegram ↔ that tenant's terminal channel. |
| `bulb-tg-<tg_id>` containers | Docker, one per tenant, `/srv/bulb-tenants/<tg_id>/` | Each customer's own Bulb gateway + bot: own filesystem, memory, workspace, SQLite log, own Chromium profile, own OS uid. Only its own directory and read-only runtime are mounted. |
| `bulb-key-proxy.service` | systemd, `172.17.0.1:18800` (docker bridge only) | Routes each request to the upstream provider that owns the requested model, injects the real API key from the host catalog, and falls back to the next provider (SubQ) when the free FlyRouter pool returns capacity/rate-limit errors. Tenant `models.json` contains only a dummy key + proxy URL; agents never see the operator key. |
| `bulb-composio-proxy.service` | systemd, `172.17.0.1:18802` (docker bridge only) | Holds the real Composio API key and scopes every call to the calling tenant's Composio `user_id` (`bulb:<tg_id>`). Tenants authenticate with a per-tenant `composio_token`; the router uses an admin token. |
| `bulb-browserd.service` | systemd, `172.17.0.1:18801` | Per-tenant on-demand browser supervisor. Starts `bulb-br-<tg_id>` sharing the tenant gateway's network namespace, then sleeps it after 15 min idle (60 min max awake). Token-authenticated; no tenant has Docker access. |
| `bulb-tenant-manager` | `/usr/local/bin/bulb-tenant-manager` (root, `sudo -n` for `bulbbot`) | Allocates uid, directory, proxy config, browser and Composio tokens, migrates old data, starts/recreates tenant containers. |
| `bulb-apps` | `/usr/local/bin/bulb-apps` (mounted read-only in tenants) | In-chat CLI the agent uses to list/connect apps and search/execute Composio tools on the tenant's connected accounts. |
| Node 24.24.0 | `/opt/node24/bin/node` (mounted read-only) | Runtime for Pots and the router (VM is aarch64). |
| Public Telegram bot | [@BulbChatBot](https://t.me/BulbChatBot) | Single entry point on the landing page ("Message Bulb"). |
| Landing page | `https://chat.bulb.advybe.space/` (`/srv/bulb-chat-landing`) | Bulb copy, CTA opens `t.me/BulbChatBot`. |

## On-demand browser / sleeping compute

Agents are event-driven and sleep between messages. No browser, desktop or VNC runs while idle. When a task needs a rendered page, JavaScript, a sign-in or a visual check, the agent runs `bulb-browser start` (or `open <url>`), uses `shot` / `eval` / `tabs`, then `bulb-browser stop`. That CLI talks to `bulb-browserd`, which starts `bulb-br-<tg_id>` from `ghcr.io/elie222/rakazo/computer:latest` with `--network container:bulb-tg-<tg_id>` (so VNC is reachable at 127.0.0.1:5909 inside the tenant gateway) and its own `browser-home/` profile. The browser sleeps after 15 min idle with no active VNC/CDP sessions (or 60 min max awake). For logins, 2FA, CAPTCHA or payment, the agent issues `bulb page desktop --text ...` so the customer does that one step on their phone via a one-time link. See `/workspace/bulb-saas-audit.md` for the full audit and test results.

## Per-user model

One Telegram bot, many isolated agents:

1. A person messages `@BulbChatBot`.
2. `bulb-router` looks up their Telegram user id in `/srv/bulb-chat/router/router.db`.
3. First contact → it calls `bulb-tenant-manager provision tg_<id>`, which creates `/srv/bulb-tenants/<id>/` with a dedicated uid (20001+), `.pi/agent/models.json` (dummy key + key proxy), `browser.token`, a `composio_token` in the registry, `browser-home/`, `shots/`, and starts container `bulb-tg-<id>` from `node:22-slim` with the read-only `/opt/node24` runtime and CLIs mounted.
4. Inside the container, bot `tg_<id>` has its own `bot.json`, `AGENTS.md` (short, consumer-friendly Bulb persona; upstream Pots behavior restored and rebranded `pots` → `bulb`), `responsibilities.md`, `notes.md`, `bot.sqlite`, `memory/`, `workspace/`.
5. The router bridges Telegram ↔ the tenant's `terminal/platform.jsonl` (group `bulbrouter`, mode 660). All other tenant files are mode 600 owned by the tenant uid — the router cannot read them.
6. Each tenant only sees its own bind-mounted directory and read-only runtime: no host sudo, no Docker socket, no other tenants' data, no real model key.

So every customer gets their own isolated Bulb container with its own context, browser and sign-ins.

## Telegram commands

| Command | Effect |
| --- | --- |
| `/start` | Welcome message + first-time goal menu (inline buttons) |
| `/apps` | Show app-connect buttons for the person's saved goal |
| `/new` | Turns the page (fresh context; memory and notes stay) |
| `/help` | Short help |

Attachments: photos, documents, voice and audio are downloaded into the tenant's terminal files folder and handed to the bot.

## First-time onboarding and connected apps (Composio)

A brand-new Telegram user gets the onboarding menu on first contact (or `/start`): a welcome from Bulb plus six goal buttons — 📣 Run my ads, 🎨 Create content, 📱 Manage my socials, 🚀 Grow my brand, 🎬 Run my YouTube business, 🤖 Explore my AI agents.

1. **Goal tap** → router replies with a numbered logo grid of the goal's apps (`https://chat.bulb.advybe.space/apps/goal-<key>.png`) and numbered buttons (e.g. Run my ads → Meta Ads, Google Ads, TikTok Ads, LinkedIn Ads; Create content → Canva, Google Drive, YouTube, Instagram; Manage my socials → Instagram, Facebook, TikTok, LinkedIn, X; Grow my brand → socials, Google Analytics, Meta/Google Ads; YouTube → YouTube, Canva, Google Drive, Google Analytics; Explore my AI agents → Chief, Ads Manager, Social Media Manager, Content Creator).
2. **App tap** → router calls `bulb-composio-proxy /connect`, which creates a private connection for `bulb:<tg_id>` and resolves it server-side straight to the provider's own OAuth URL (`accounts.google.com`, `instagram.com`, `facebook.com`, `business-api.tiktok.com`, `canva.com`, etc.). The user gets a message with that app's real logo (`https://chat.bulb.advybe.space/apps/<slug>.png`), a direct URL button ("▶️ Connect YouTube"), and an "✅ I've connected" button — no Composio dashboard/connect page is ever shown. Toolkits that need an extra field (Google Ads customer ID) are asked for it in chat before the link is created.
3. **Confirmation** → router polls the connection every 4 s (up to 15 min) and also checks on tap; when status becomes `ACTIVE` it edits the caption to "✅ <app> is connected", marks the button connected and shows the remaining apps for that goal.
4. **Done** → "✅ Done — let's start" marks the user onboarded and wakes their tenant agent with "I connected <apps>. Let's get started."

The callback landing page is `https://chat.bulb.advybe.space/connected/` (`/srv/bulb-chat-landing/connected/index.html`). Apps that need custom developer credentials (X/Twitter, LinkedIn Ads, Snapchat, Threads) show a friendly "coming soon / needs your own developer app" note instead of a broken connect button.

**Removing the last Composio branding (provider consent screen):** with Composio-managed OAuth apps, Google/Meta's own sign-in page still says "to continue to Composio" because the OAuth client belongs to Composio. Register Bulb's own OAuth app with each provider (authorized redirect URI `https://backend.composio.dev/api/v3/toolkits/auth/callback`) and run `sudo /usr/local/bin/bulb-register-oauth-app <toolkit> <client_id> <client_secret> [scopes...]`. The proxy automatically prefers custom auth configs and uses `POST /api/v3.1/connected_accounts` with `long_redirect_url` to return a direct provider URL whose consent screen says "Bulb".

Inside the tenant container, the agent can connect and use apps itself via `bulb-apps`:

```sh
bulb-apps list                          # connected apps
bulb-apps apps <search>                 # find apps
bulb-apps connect <app>                 # sends a branded connect button to the person (no URL in chat)
bulb-apps tools <app> <what you need>   # find the right action
bulb-apps tool <TOOL_SLUG>              # inputs a tool needs
bulb-apps run <TOOL_SLUG> '<json>' [approval_id]  # run it on their connected account
bulb-apps status <connection_id>        # check a link
```

`bulb-apps connect` calls the router's local API (`172.17.0.1:18803/connect-card`), which sends the same app-logo + direct-button card as onboarding. The router also converts any long OAuth URL that slips into a plain agent message into a Telegram inline button (`sendText` safety net). The tenant's `AGENTS.md` and `.agents/skills/connected-apps/SKILL.md` forbid pasting sign-in links in chat. The real Composio key lives only in `/srv/bulb-chat/.pots/secrets/composio.env` (mode 600, `bulbbot`); tenants only hold a per-tenant token that the proxy maps to their `bulb:<tg_id>` user id.

## Policy guardrails (Open Instinct architecture ported to Bulb)

`/usr/local/bin/bulb-policy.py` is the single policy/audit/budget/approval engine, backed by `/srv/bulb-chat/audit/bulb-policy.sqlite` (mode 660, root:`bulbrouter`). Every side effect passes through a host-side proxy check — not just a prompt instruction:

- **Model budget (`bulb-key-proxy.py`, port 18800):** each tenant now has its own `model_token` in `registry.json` and `.pi/agent/models.json`. Every request is authenticated, checked against the daily token/model-call budget (`free`: 2M tokens / 250 calls; `pro`: 10M / 1200), and recorded with actual `usage` tokens + tool-call count. Over-budget calls return a customer-safe 429; denials and calls are audited.
- **Tool policy (`bulb-composio-proxy.py`, port 18802):** `/execute` checks budget and evaluates the tool slug/args (`yes` / `ask` / `no`). Read/draft/research tools run without asking so the agent stays active; outward-facing actions (send email/message, publish, ads create/update, delete, spend) require approval; restricted admin/billing actions and spend > $500 are denied. Spend > $50 is always `ask`.
- **Approval service:** an `ask` tool creates a pending approval and calls the router's `/approval-request` endpoint, which sends a Telegram message with `✅ Yes, do it` / `❌ No`. Tapping calls `POST /approval` on the Composio proxy; `APPROVED` lets the exact tool+args retry with its `approval_id`, `DENIED` blocks it. Outcome is appended to the tenant's inbox so the agent continues or stops.
- **Audit trail:** `usage`, `approvals`, and `audit` tables record every model call, tool decision, approval, and budget denial. `sudo python3 /usr/local/bin/bulb-policy.py stats [tenant]` prints current usage.
- **Trust tiers from Open Instinct are intentionally not ported**: Bulb is 1:1 (the Telegram user is the owner), so all seven tiers collapse to `owner`. The capability table, approval boundary, and audit log are the reusable parts.

## Model / AI wiring

- `/srv/bulb-chat/.pi/agent/models.json` (owned by `bulbbot`, mode 600) is the **host-only** catalog with real keys. Active provider: `flyrouter/deepseek-v4.1-flash-1214-free` via `https://api.flyrouter.ai/v1` (OpenAI-compatible, 1M context, 64K max output, text+image, reasoning, tool calls, free tier). `subq/subq-savant-1.4` remains configured as a fallback; the key proxy automatically retries on SubQ when FlyRouter's free pool returns capacity/rate-limit errors, so conversations keep working. Default for new tenants is `BULB_MODEL` in the router (currently `flyrouter/deepseek-v4.1-flash-1214-free`).
- To switch all tenants to any model defined in the host catalog, run `sudo /usr/local/bin/bulb-tenant-manager switch-model <provider> <model_id>` — it rewrites each tenant's `models.json` (dummy key + proxy URL) and `bot.json`, then restarts the tenant gateways.
- Change the default for new tenants with `BULB_MODEL` in `bulb-router.service` and restart the unit.
- Customer-safe outage copy lives in each bot's `bot.json` under `outage` (also in the router's tenant template). Never let internal provider errors or CLI names reach users.
- The runtime package was rebranded: `Pots` → `Bulb` in model-facing dist strings, skills and docs. Re-apply that replacement after any `npm install -g pi-durable-bot@...` upgrade (see `/workspace/bulb-saas-audit.md`).
- Keys live in `/srv/bulb-chat/.pi/agent/models.json`, `/srv/bulb-chat/.pots/secrets/telegram-bulb.env`, and `/srv/bulb-chat/.pots/secrets/composio.env` (mode 600, `bulbbot` only).

## Limits and operations

- Per-user daily message cap: `BULB_DAILY_LIMIT` (default 300) in `bulb-router.service`; change and restart the unit.
- Ops CLI (run as `bulbbot`):

  ```sh
  sudo -u bulbbot /opt/node24/bin/node /srv/bulb-chat/router/admin.mjs list
  sudo -u bulbbot /opt/node24/bin/node /srv/bulb-chat/router/admin.mjs show <tg_id>
  sudo -u bulbbot /opt/node24/bin/node /srv/bulb-chat/router/admin.mjs block <tg_id>
  sudo -u bulbbot /opt/node24/bin/node /srv/bulb-chat/router/admin.mjs unblock <tg_id>
  sudo -u bulbbot /opt/node24/bin/node /srv/bulb-chat/router/admin.mjs plan <tg_id> pro
  sudo /usr/local/bin/bulb-tenant-manager switch-model flyrouter deepseek-v4.1-flash-1214-free
```

- Logs: `sudo journalctl -u bulb-router.service -f`, `sudo journalctl -u bulb-key-proxy.service -f`, `sudo journalctl -u bulb-composio-proxy.service -f`, `sudo docker logs -f bulb-tg-<tg_id>`.
- Restart: `sudo systemctl restart bulb-router.service bulb-key-proxy.service bulb-composio-proxy.service bulb-browserd.service`.
- After changing tenant env or mounts, recreate containers with `sudo /usr/local/bin/bulb-tenant-manager recreate-all`.
- The old `bulb-assist-agent` container was stopped and its restart policy set to `no`; it was polling the same Telegram token, which Telegram allows only once. `docker start bulb-assist-agent` would break `@BulbChatBot` until it is stopped again.

## Commercial hardening path (next steps)

Current state is a working multi-tenant deployment: one container per tenant, host-side key/browser/Composio proxies, and per-tenant app connections. For paid production use:

1. **Accounts and billing** — link each `tg_id` to a Bulb/Rakazo account (the app already has `messaging_link_codes`, `messaging_identities`, `bulb_billing_entitlements`). Add a `/link CODE` flow in the router or reuse the app's hosted messaging link codes, then gate on `plan`/`status`/`currentPeriodEndAt` instead of only a daily cap.
2. **Usage metering** — record tokens/cost per tenant (the model responses include usage; the router or a Pots hook can log it to `router.db`) and bill against `model_credit_accounts`.
3. **Isolation** — already one container per tenant (`bulb-tg-<tg_id>`) with per-tenant uid, no host sudo/Docker, and host-side key/Composio/browser proxies; next step is per-tenant network/egress policy if tenants become untrusted.
4. **Scale** — each tenant container runs its own gateway (~150–250 MB baseline); move to a shared pool or smaller per-tenant runtime when the tenant count grows past a few dozen.
5. **Channels** — iMessage/WhatsApp can be added as additional front-ends that call the same tenant resolution and terminal bridge (or as native Pots channels once per-tenant tokens exist).
