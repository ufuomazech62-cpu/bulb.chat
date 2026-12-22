# Bulb Chat (`bulb.chat`)

**Bulb** is an AI team you message in chat: a **Chief** who plans the work, an **Ads Manager** who runs campaigns, a **Social Media Manager** who posts and replies, and a **Content Creator** who writes and designs. One isolated agent workspace per person, one-tap app connections, an on-demand browser, and host-enforced policy, budget and approval guardrails.

This repo is the whole stack: the multi-tenant Telegram router, the tenant containers, the model and Composio proxies, the policy engine, and the landing page.

- Live: **https://chat.bulb.advybe.space/**
- Telegram: **https://t.me/BulbChatBot**

## How it works

```
Telegram user ──▶ router (long poll, one public bot)
                     │  provisions a tenant on first message
                     ▼
            tenant container (node:22-slim, own uid, own workspace, own SQLite)
                     │
      ┌──────────────┼───────────────┐
      ▼              ▼               ▼
 key proxy       composio proxy   browser daemon
 :18800          :18802           :18801
 (real model     (real app keys,  (per-tenant browser,
  keys, budget)   approvals)       sleeps when idle)
```

## Layout

| Path | Role |
|---|---|
| `router/router.mjs` | Public Telegram bot (`@BulbChatBot`), tenant provisioning, Telegram ↔ tenant bridge, onboarding, local API on `18803` |
| `router/admin.mjs` | Ops CLI (`list`, etc.) |
| `router/AGENTS.template.md`, `router/connected-apps-SKILL.md`, `router/responsibilities.md` | Tenant agent persona and app skills |
| `bin/bulb-tenant-manager` | Allocates uid/dir/tokens, starts `bulb-tg-<tg_id>` containers, switches models |
| `bin/bulb-key-proxy.py` | `172.17.0.1:18800` — injects real model keys, FlyRouter → SubQ fallback, per-tenant token budget |
| `bin/bulb-composio-proxy.py` | `172.17.0.1:18802` — holds the Composio key, resolves direct provider OAuth URLs, app-logo connect cards, tool policy + approvals |
| `bin/bulb-policy.py` | Policy capability table, daily budgets, approval store, audit log (`bulb-policy.sqlite`) |
| `bin/bulb-apps` | In-container CLI the agent uses to connect apps and run Composio tools |
| `bin/bulb-browserd.py`, `bin/bulb-browser`, `bin/bulb-browser-client`, `browser/` | On-demand per-tenant browser (`18801`), sleeps after 15 min idle |
| `bin/bulb-register-oauth-app` | Register Bulb's own provider OAuth apps (removes Composio from consent screens) |
| `systemd/` | Unit files: `bulb-router`, `bulb-key-proxy`, `bulb-composio-proxy`, `bulb-browserd` |
| `landing/` | The static landing page served at `/srv/bulb-chat-landing` (plus `connected/` OAuth callback) |
| `docs/` | Deployment architecture and SaaS audit |

## Secrets are NOT in this repo

All live secrets stay on the host, mode 600, owned by `bulbbot`:

- `/srv/bulb-chat/.pi/agent/models.json` — model provider catalog with real keys
- `/srv/bulb-chat/.pots/secrets/telegram-bulb.env` — public Telegram bot token
- `/srv/bulb-chat/.pots/secrets/composio.env` — Composio API key + admin token
- `/srv/bulb-chat/router/router.db`, `/srv/bulb-tenants/registry.json`, `/srv/bulb-chat/audit/bulb-policy.sqlite` — runtime state

Tenants only ever receive per-tenant proxy tokens and a dummy model key.

## Activate the Telegram bot

The router is installed and enabled, but it needs a bot token of its own (one poller per token — never share another bot's):

```sh
# create a bot with @BotFather (/newbot), then on the VM:
sudo bulb-set-token <token> <bot_username_without_@>
```

That writes `/srv/bulb-chat/.pots/secrets/telegram-bulb.env`, pins `BULB_BOT_USERNAME` for the unit and restarts `bulb-router.service`. The first message to the bot provisions that person's tenant container automatically.

## Deploy

`deploy.sh` syncs this repo onto a provisioned VM (timestamped backup of every replaced file, then a restart of the four units):

```sh
./deploy.sh
```

The landing page is plain static files: copy `landing/` to `/srv/bulb-chat-landing` and point an nginx `server` block at it.

## Policy defaults

| Plan | Daily tokens | Model calls | Tool calls |
|---|---|---|---|
| `free` | 2M | 250 | 300 |
| `pro` | 10M | 1200 | 1500 |

Read/draft/research tools run automatically. Outward-facing actions (send, publish, ad changes, deletes, spend) need a Telegram yes/no approval. Admin/billing tools and spend over $500 are denied. Every decision is written to the audit log.
