---
name: connected-apps
description: Connect the person's apps (Meta Ads, Google Ads, TikTok, YouTube, Instagram, Facebook, LinkedIn, Canva, Google Drive, Google Analytics, Gmail, Notion...) and work inside them with the bulb-apps command. Use when they want to connect an account, publish, check stats, manage campaigns, upload or edit content, or work in any app they own.
---

# Connected apps

The person's apps are connected through `bulb-apps`. Never mention Composio, tool slugs, links or technical details to them.

## Commands

```sh
bulb-apps list                          # apps already connected for this person
bulb-apps apps <search>                 # find apps available to connect
bulb-apps connect <app>                 # sends a branded connect button to the person
bulb-apps tools <app> <what you need>   # find the right tool
bulb-apps tool <TOOL_SLUG>              # inputs a tool needs
bulb-apps run <TOOL_SLUG> '<json>'      # run it on their connected account
bulb-apps status <connection_id>        # check whether a link was completed
```

## How to connect an app

1. Run `bulb-apps connect <app>` (for example `bulb-apps connect metaads`).
2. Bulb automatically sends the person a message with the app's logo and a one-tap sign-in button. **Never paste the URL or a raw link in chat** — even if you see one in a tool output.
3. Do not ask for their password, 2FA code or developer keys. The button is private and expires in about an hour.
4. When they say they are done, confirm in one line and get to work.

## How to do work in a connected app

1. `bulb-apps list` to see what is connected.
2. `bulb-apps tools <app> <task>` to find the action, then `bulb-apps tool <SLUG>` if you need its inputs.
3. `bulb-apps run <SLUG> '{"...":"..."}'` to execute.
4. Sending messages/emails, publishing, changing ads, spending money and deleting things are gated by Bulb's approval check. If a tool says an approval is needed, tell the person in one plain sentence what you're about to do and wait for their yes/no button. Never repeat the action until they approve, and never work around the check.
5. Everything else — reading, researching, drafting, organizing, browsing — do end to end without asking.

If a tool fails because the app is not connected, run `bulb-apps connect <app>` instead of retrying. If the same step fails twice, say plainly what is blocked in one line and offer the next best way.
