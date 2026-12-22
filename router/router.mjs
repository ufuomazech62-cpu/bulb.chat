#!/usr/bin/env node
// Bulb multi-tenant Telegram router for Pots (pi-durable-bot).
// One public Telegram bot (@BulbChatBot) serves many people. Every Telegram
// user gets their own isolated Pots bot (own folder, memory, workspace, SQLite
// log) inside the shared gateway, and this router bridges Telegram <-> that
// bot's terminal channel.

import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import dns from "node:dns";
import { execFileSync } from "node:child_process";

dns.setDefaultResultOrder("ipv4first");

const TENANTS_DIR = process.env.TENANTS_DIR || "/srv/bulb-tenants";
const SECRETS_FILE = process.env.TELEGRAM_SECRETS || "/srv/bulb-chat/.pots/secrets/telegram-bulb.env";
const ROUTER_DIR = process.env.ROUTER_DIR || "/srv/bulb-chat/router";
const DB_PATH = path.join(ROUTER_DIR, "router.db");
const TEMPLATE_FILE = path.join(ROUTER_DIR, "AGENTS.template.md");
const RESPONSIBILITIES_FILE = path.join(ROUTER_DIR, "responsibilities.md");
const BOT_MODEL = process.env.BULB_MODEL || "flyrouter/deepseek-v4.1-flash-1214-free";
const DAILY_LIMIT = Number(process.env.BULB_DAILY_LIMIT || 300);
const TG_API_BASE = process.env.TG_API_BASE || "https://api.telegram.org";
const BOT_USERNAME = process.env.BULB_BOT_USERNAME || "BulbChatBot";

function log(message, data = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), service: "bulb-router", message, ...data }));
}

function readToken() {
  const text = fs.readFileSync(SECRETS_FILE, "utf8");
  const match = /^\s*(?:export\s+)?TELEGRAM_BOT_TOKEN\s*=\s*(.*?)\s*$/m.exec(text);
  if (!match) throw new Error(`TELEGRAM_BOT_TOKEN not found in ${SECRETS_FILE}`);
  return match[1].replace(/^["'](.*)["']$/, "$1");
}

const TOKEN = readToken();
const API = `${TG_API_BASE}/bot${TOKEN}`;

fs.mkdirSync(ROUTER_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    tg_id TEXT PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    bot_id TEXT NOT NULL,
    offset INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    msg_count INTEGER NOT NULL DEFAULT 0,
    day TEXT,
    day_count INTEGER NOT NULL DEFAULT 0,
    linked_email TEXT
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`);
// Lightweight migrations for existing databases.
const existingColumns = db.prepare("PRAGMA table_info(users)").all().map((row) => row.name);
const hadOnboarding = existingColumns.includes("welcomed");
for (const [column, ddl] of [
  ["blocked", "ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0"],
  ["plan", "ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'"],
  ["onboarded", "ALTER TABLE users ADD COLUMN onboarded INTEGER NOT NULL DEFAULT 0"],
  ["welcomed", "ALTER TABLE users ADD COLUMN welcomed INTEGER NOT NULL DEFAULT 0"],
  ["goal", "ALTER TABLE users ADD COLUMN goal TEXT"],
]) {
  if (!existingColumns.includes(column)) db.exec(ddl);
}
// Existing conversations before this release already know Bulb; only /start shows the menu.
if (!hadOnboarding) db.exec("UPDATE users SET welcomed = 1, onboarded = 1");

const getUser = db.prepare("SELECT * FROM users WHERE tg_id = ?");
const insertUser = db.prepare(
  "INSERT INTO users (tg_id, username, first_name, bot_id, offset, created_at, last_seen_at, msg_count, day, day_count) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0)",
);
const touchUser = db.prepare("UPDATE users SET username = ?, first_name = ?, last_seen_at = ? WHERE tg_id = ?");
const bumpUsage = db.prepare("UPDATE users SET msg_count = msg_count + 1, day = ?, day_count = ? WHERE tg_id = ?");
const setOffset = db.prepare("UPDATE users SET offset = ? WHERE tg_id = ?");
const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
const setMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
const markWelcomed = db.prepare("UPDATE users SET welcomed = 1 WHERE tg_id = ?");
const setGoal = db.prepare("UPDATE users SET goal = ? WHERE tg_id = ?");
const setOnboarded = db.prepare("UPDATE users SET onboarded = 1 WHERE tg_id = ?");

function meta(key) {
  return getMeta.get(key)?.value;
}

function setMetaValue(key, value) {
  setMeta.run(key, String(value));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function tg(method, params = {}, timeoutMs = 45000) {
  const res = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({ ok: false, description: "invalid json" }));
  if (!body.ok) {
    const error = new Error(body.description || `telegram ${method} failed`);
    error.code = body.error_code;
    throw error;
  }
  return body.result;
}

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function extractLongUrl(text) {
  const m = String(text).match(/https?:\/\/[^\s<>"')]+/);
  if (!m) return null;
  const url = m[0].replace(/[.,;:!?]+$/, "");
  if (url.length < 120 || !/client_id=|oauth|authorize|redirect_uri=/i.test(url)) return null;
  return url;
}

async function sendText(chatId, text) {
  const longUrl = extractLongUrl(text);
  if (longUrl) {
    const clean = String(text).replace(longUrl, "").trim() || "Tap below to sign in and connect.";
    return sendRich(chatId, clean, { inline_keyboard: [[{ text: "🔗 Connect / Open link", url: longUrl }]] });
  }
  const chunks = [];
  let rest = String(text ?? "").trim();
  if (!rest) return;
  while (rest.length > 4000) {
    let cut = rest.lastIndexOf("\n", 4000);
    if (cut < 2000) cut = rest.lastIndexOf(" ", 4000);
    if (cut < 2000) cut = 4000;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  chunks.push(rest);
  for (const chunk of chunks) {
    let sent = false;
    for (let attempt = 1; attempt <= 3 && !sent; attempt += 1) {
      try {
        await tg("sendMessage", { chat_id: chatId, text: chunk, link_preview_options: { is_disabled: true } });
        sent = true;
      } catch (error) {
        log("send failed", { chat: String(chatId), attempt, error: String(error) });
        if (attempt < 3) await sleep(500 * attempt);
      }
    }
  }
}

// Typing indicator per chat while the bot works.
const typing = new Map();
function startTyping(chatId) {
  const key = String(chatId);
  if (typing.has(key)) return;
  const entry = { started: Date.now() };
  entry.timer = setInterval(() => {
    if (Date.now() - entry.started > 90000) return stopTyping(chatId);
    tg("sendChatAction", { chat_id: chatId, action: "typing" }, 8000).catch(() => {});
  }, 4500);
  typing.set(key, entry);
  tg("sendChatAction", { chat_id: chatId, action: "typing" }, 8000).catch(() => {});
}
function stopTyping(chatId) {
  const key = String(chatId);
  const entry = typing.get(key);
  if (!entry) return;
  clearInterval(entry.timer);
  typing.delete(key);
}

function botDirOf(botId) {
  return path.join(TENANTS_DIR, botId, ".pots", "bots", botId);
}

function socketPathOf(botId) {
  const dir = botDirOf(botId);
  const name = `pots-${createHash("sha256").update(dir).digest("hex").slice(0, 16)}`;
  const socket = path.join(dir, "control.sock");
  return Buffer.byteLength(socket) < 100 ? socket : path.join("/tmp", `${name}.sock`);
}

async function controlCall(botId, method, route, body) {
  const socketPath = socketPathOf(botId);
  const http = await import("node:http");
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve) => {
    const req = http.request(
      { socketPath, method, path: route, timeout: 20000, headers: payload ? { "content-type": "application/json" } : {} },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            resolve({ ok: false, error: "bad response" });
          }
        });
      },
    );
    req.on("error", (error) => resolve({ ok: false, error: String(error) }));
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(payload);
  });
}

function provisionTenant(tgUser) {
  const tgId = String(tgUser.id);
  const botId = `tg_${tgId}`;
  const existing = getUser.get(tgId);
  if (existing) return existing;
  execFileSync("sudo", ["-n", "/usr/local/bin/bulb-tenant-manager", "provision", botId, tgUser.first_name || "", tgUser.username || ""], { stdio: "pipe" });
  const dir = botDirOf(botId);
  const definition = {
    name: "Bulb",
    model: BOT_MODEL,
    thinking: "medium",
    judge: "off",
    channels: [{ id: "terminal", type: "terminal" }],
    vnc: { port: 5909 },
    settings: { maxChildren: 3, autoMemory: true, memoryExtraction: false, memoryTidy: true },
    outage: {
      waiting: "One moment — {cause}. I'll pick this back up {when}.",
      limit: "I'm getting too many requests right now",
      overloaded: "my AI service is busy",
      network: "I can't reach my AI service",
      slow: "my AI service is slow to answer",
      other: "my AI service didn't answer",
      at: "around {time}",
      later: "in a few minutes",
      stopped: "I'm paused: {cause}. I'll pick this back up {when}.",
      noUsage: "I'm paused: {cause}. I'll pick this back up {when}.",
      unchecked: "I'm offline for now. Send me a message in a bit and I'll try again.",
      login: "I'm temporarily unavailable. I'll be back shortly.",
      refused: "I couldn't finish that one. Try saying it another way.",
    },
  };
  // bot.json is provisioned by bulb-tenant-manager (isolated container).
  const displayName = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ").trim() || tgUser.username || "there";
  const handle = tgUser.username ? ` (@${tgUser.username})` : "";
  // AGENTS.md is rendered by bulb-tenant-manager from the same template.
  if (!fs.existsSync(path.join(dir, "responsibilities.md"))) {
    fs.writeFileSync(path.join(dir, "responsibilities.md"), fs.readFileSync(RESPONSIBILITIES_FILE, "utf8"), { mode: 0o600 });
  }
  if (!fs.existsSync(path.join(dir, "notes.md"))) fs.writeFileSync(path.join(dir, "notes.md"), "", { mode: 0o600 });
  const platformFile = path.join(dir, "terminal", "platform.jsonl");
  const offset = fs.existsSync(platformFile) ? fs.statSync(platformFile).size : 0;
  const now = Date.now();
  insertUser.run(tgId, tgUser.username ?? null, displayName, botId, offset, now, now, dayKey());
  log("tenant provisioned", { tg_id: tgId, bot_id: botId, name: displayName });
  return getUser.get(tgId);
}

function dayKey() {
  return new Date().toISOString().slice(0, 10);
}

function appendIncoming(tenant, text, files = []) {
  const dir = botDirOf(tenant.bot_id);
  fs.mkdirSync(path.join(dir, "terminal"), { recursive: true, mode: 0o700 });
  const record = {
    id: `m-${randomUUID()}`,
    type: "message",
    at: Date.now(),
    place: "dm-bulbbot",
    person: "bulbbot",
    text,
    ...(files.length ? { files } : {}),
  };
  fs.appendFileSync(path.join(dir, "terminal", "platform.jsonl"), JSON.stringify(record) + "\n");
}

async function downloadTelegramFile(fileId, fileName, dir) {
  const info = await tg("getFile", { file_id: fileId });
  if (!info.file_path) throw new Error("no file_path");
  const res = await fetch(`${TG_API_BASE}/file/bot${TOKEN}/${info.file_path}`, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`download failed ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const safe = (fileName || path.basename(info.file_path)).replace(/[^\w.\-]+/g, "_").slice(0, 120);
  const rel = `files/${fileId.slice(-12)}_${safe}`;
  fs.writeFileSync(path.join(dir, rel), buffer);
  return { rel, size: buffer.length };
}

async function incomingFiles(message, tenant) {
  const dir = path.join(botDirOf(tenant.bot_id), "terminal");
  const list = [];
  const items = [];
  if (message.photo?.length) {
    const best = message.photo[message.photo.length - 1];
    items.push({ id: best.file_id, name: "photo.jpg", type: "image/jpeg", size: best.file_size });
  }
  if (message.document) {
    items.push({ id: message.document.file_id, name: message.document.file_name, type: message.document.mime_type, size: message.document.file_size });
  }
  if (message.voice) items.push({ id: message.voice.file_id, name: "voice.ogg", type: "audio/ogg", size: message.voice.file_size });
  if (message.audio) items.push({ id: message.audio.file_id, name: message.audio.file_name || "audio.mp3", type: message.audio.mime_type, size: message.audio.file_size });
  for (const item of items) {
    try {
      const saved = await downloadTelegramFile(item.id, item.name, dir);
      list.push({ ...(item.name ? { name: item.name } : {}), ...(item.type ? { type: item.type } : {}), url: saved.rel, ...(item.size ? { size: item.size } : {}) });
    } catch (error) {
      log("file download failed", { tg_id: tenant.tg_id, error: String(error) });
    }
  }
  return list;
}

const WELCOME = [
  "Hey! 👋 I'm Bulb, your AI team for building and growing your brand.",
  "",
  "I bring together a team of AI agents to help you run your ads, create content, manage your socials, handle marketing, drive growth and take care of other business tasks — all from this chat.",
  "",
  "Ready to put your AI team to work? Choose what you'd like to do below.",
].join("\n");

const HELP = [
  "Just message me like a teammate.",
  "",
  "/start — show the main menu",
  "/apps — connect or manage your apps",
  "/new — start a fresh conversation (your memory and notes stay)",
  "/help — this message",
].join("\n");

// ---------------------------------------------------------------------------
// First-time onboarding: goals -> relevant apps -> Composio OAuth connect
// ---------------------------------------------------------------------------

const COMPOSIO_PROXY = process.env.COMPOSIO_PROXY || "http://127.0.0.1:18802";
const COMPOSIO_SECRETS = process.env.COMPOSIO_SECRETS || "/srv/bulb-chat/.pots/secrets/composio.env";

function readEnvValue(file, name) {
  const text = fs.readFileSync(file, "utf8");
  const match = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*?)\\s*$`, "m").exec(text);
  return match ? match[1].replace(/^["'](.*)["']$/, "$1") : "";
}

const COMPOSIO_ADMIN = readEnvValue(COMPOSIO_SECRETS, "BULB_COMPOSIO_ADMIN_TOKEN");

async function composio(tenantId, method, route, body) {
  const res = await fetch(COMPOSIO_PROXY + route, {
    method,
    headers: {
      Authorization: `Bearer ${COMPOSIO_ADMIN}`,
      "X-Bulb-Tenant": tenantId,
      "Content-Type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.error || `HTTP ${res.status}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return data;
}

const TOOLKIT_NAMES = {
  metaads: "Meta Ads",
  googleads: "Google Ads",
  tiktok_ads: "TikTok Ads",
  linkedin_ads: "LinkedIn Ads",
  canva: "Canva",
  googledrive: "Google Drive",
  youtube: "YouTube",
  instagram: "Instagram",
  facebook: "Facebook",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
  twitter: "X (Twitter)",
  google_analytics: "Google Analytics",
};

function toolkitName(slug) {
  return TOOLKIT_NAMES[slug] || slug;
}

const APP_ICONS = {
  metaads: "📘", googleads: "🔎", tiktok_ads: "🎵", linkedin_ads: "💼",
  canva: "🎨", googledrive: "📁", youtube: "▶️", instagram: "📸",
  facebook: "👍", tiktok: "🎵", linkedin: "💼", twitter: "𝕏",
  google_analytics: "📊", gmail: "✉️", notion: "📝",
};
const APP_NUMBERS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣"];
const APP_MEDIA_BASE = "https://chat.bulb.advybe.space/apps";
const appIcon = (slug) => APP_ICONS[slug] || "🔗";
const appLogoUrl = (slug) => `${APP_MEDIA_BASE}/${slug}.png`;
const goalGridUrl = (key) => `${APP_MEDIA_BASE}/goal-${key}.png`;

const GOALS = [
  {
    key: "ads",
    title: "your ads",
    label: "📣 Run my ads",
    intro:
      "Great! 📣 Let's get your ads running.\n\nFirst, connect the advertising accounts you want your AI team to work with. Choose an account below to get started:",
    apps: [
      { toolkit: "metaads", label: "Meta Ads — Facebook & Instagram" },
      { toolkit: "googleads", label: "Google Ads" },
      { toolkit: "tiktok_ads", label: "TikTok Ads" },
      {
        toolkit: "linkedin_ads",
        label: "LinkedIn Ads",
        soon: true,
        note:
          "LinkedIn Ads needs your own LinkedIn developer app, so it isn't one-tap yet. Connect LinkedIn below for your company page and posts — or connect Meta, Google or TikTok Ads now.",
      },
    ],
  },
  {
    key: "content",
    title: "content",
    label: "🎨 Create content",
    intro:
      "Let's make content 🎨\n\nConnect the tools your content team should use — pick the ones you already have:",
    apps: [
      { toolkit: "canva", label: "Canva" },
      { toolkit: "googledrive", label: "Google Drive" },
      { toolkit: "youtube", label: "YouTube" },
      { toolkit: "instagram", label: "Instagram" },
    ],
  },
  {
    key: "socials",
    title: "your socials",
    label: "📱 Manage my socials",
    intro:
      "Let's take your socials 📱\n\nConnect the accounts you want your Social Media Manager to run. Choose one to get started:",
    apps: [
      { toolkit: "instagram", label: "Instagram" },
      { toolkit: "facebook", label: "Facebook" },
      { toolkit: "tiktok", label: "TikTok" },
      { toolkit: "linkedin", label: "LinkedIn" },
      {
        toolkit: "twitter",
        label: "X (Twitter)",
        soon: true,
        note:
          "X needs your own X developer app, so it isn't one-tap yet. Connect Instagram, Facebook, TikTok or LinkedIn now — I'll flag X the moment it's ready.",
      },
    ],
  },
  {
    key: "grow",
    title: "growing your brand",
    label: "🚀 Grow my brand",
    intro:
      "Let's grow your brand 🚀\n\nConnect the accounts that matter most for growth — socials, ads and analytics:",
    apps: [
      { toolkit: "instagram", label: "Instagram" },
      { toolkit: "facebook", label: "Facebook" },
      { toolkit: "tiktok", label: "TikTok" },
      { toolkit: "linkedin", label: "LinkedIn" },
      { toolkit: "google_analytics", label: "Google Analytics" },
      { toolkit: "metaads", label: "Meta Ads — Facebook & Instagram" },
      { toolkit: "googleads", label: "Google Ads" },
    ],
  },
  {
    key: "youtube",
    title: "your YouTube business",
    label: "🎬 Run my YouTube business",
    intro:
      "Let's get your YouTube business moving! 🎬\n\nConnect your YouTube channel so your agents can help with content, channel growth, publishing and performance insights. You can also connect your creative tools to get more done.",
    apps: [
      { toolkit: "youtube", label: "YouTube" },
      { toolkit: "canva", label: "Canva" },
      { toolkit: "googledrive", label: "Google Drive" },
      { toolkit: "google_analytics", label: "Google Analytics" },
    ],
  },
  {
    key: "agents",
    title: "your AI team",
    label: "🤖 Explore my AI agents",
    intro:
      "Your Bulb team is built around four roles:\n\n👑 Chief — your account lead. Plans the work, hands tasks to the right agent, checks results and reports back to you.\n\n📣 Ads Manager — builds and runs your ad campaigns, watches spend and performance, and improves what isn't working.\n\n📱 Social Media Manager — plans and publishes your posts, replies to comments and DMs, and keeps your channels active.\n\n🎨 Content Creator — writes posts, scripts, emails and captions, and designs visuals with your connected tools.\n\nTell me what you want to grow and I'll put the right agents to work.",
    apps: [],
  },
];

function goalByKey(key) {
  return GOALS.find((g) => g.key === key);
}

function goalKeyboard() {
  return { inline_keyboard: GOALS.map((g) => [{ text: g.label, callback_data: `goal:${g.key}` }]) };
}

function agentsKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "📣 Run my ads", callback_data: "goal:ads" }],
      [{ text: "🎨 Create content", callback_data: "goal:content" }],
      [{ text: "📱 Manage my socials", callback_data: "goal:socials" }],
      [{ text: "🚀 Grow my brand", callback_data: "goal:grow" }],
      [{ text: "🎬 Run my YouTube business", callback_data: "goal:youtube" }],
      [{ text: "⬅️ Main menu", callback_data: "menu" }],
    ],
  };
}

async function sendRich(chatId, text, replyMarkup) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await tg("sendMessage", {
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (error) {
      log("rich send failed", { chat: String(chatId), attempt, error: String(error) });
      if (attempt < 3) await sleep(500 * attempt);
    }
  }
  return null;
}

async function sendCard(chatId, photoUrl, caption, replyMarkup) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await tg("sendPhoto", {
        chat_id: chatId,
        photo: photoUrl,
        caption,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (error) {
      log("photo send failed", { chat: String(chatId), attempt, error: String(error) });
      if (attempt < 3) await sleep(500 * attempt);
    }
  }
  return sendRich(chatId, caption, replyMarkup);
}

async function editCaption(chatId, messageId, caption, replyMarkup) {
  try {
    await tg("editMessageCaption", {
      chat_id: chatId,
      message_id: messageId,
      caption,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (error) {
    if (!String(error).includes("message is not modified")) log("caption edit failed", { error: String(error) });
  }
}

async function editMessage(chatId, messageId, text, replyMarkup) {
  try {
    await tg("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      link_preview_options: { is_disabled: true },
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (error) {
    if (!String(error).includes("message is not modified")) log("edit failed", { error: String(error) });
  }
}

async function answerCallback(id, text) {
  try {
    await tg("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });
  } catch (error) {
    log("answer callback failed", { error: String(error) });
  }
}

async function activeToolkits(tenantId) {
  try {
    const data = await composio(tenantId, "GET", "/connections");
    return new Set((data.connections || []).filter((c) => c.status === "ACTIVE").map((c) => c.toolkit));
  } catch (error) {
    log("connections lookup failed", { tenant: tenantId, error: String(error) });
    return new Set();
  }
}

async function appsKeyboard(tenantId, goalKey) {
  const goal = goalByKey(goalKey);
  if (!goal) return goalKeyboard();
  const active = await activeToolkits(tenantId);
  const rows = [];
  goal.apps.forEach((app, i) => {
    const num = APP_NUMBERS[i] ? `${APP_NUMBERS[i]} ` : "";
    if (active.has(app.toolkit)) {
      rows.push([{ text: `${num}✅ ${app.label}`, callback_data: `connected:${app.toolkit}` }]);
    } else if (app.soon) {
      rows.push([{ text: `${num}${app.label}`, callback_data: `soon:${goalKey}:${app.toolkit}` }]);
    } else {
      rows.push([{ text: `${num}${app.label}`, callback_data: `app:${goalKey}:${app.toolkit}` }]);
    }
  });
  if (goal.apps.length) rows.push([{ text: "✅ Done — let's start", callback_data: `done:${goalKey}` }]);
  rows.push([{ text: "⬅️ Main menu", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

const pendingConnections = new Map();
const pendingFields = new Map();
const handledConnections = new Set();

async function sendConnectCard(chatId, tenantId, goalKey, toolkit, app, d) {
  const caption = `${app.label}\n\nTap the button below to sign in to ${toolkitName(toolkit)}. This link is private to you and expires in about an hour.`;
  const markup = {
    inline_keyboard: [
      [{ text: `${appIcon(toolkit)} Connect ${toolkitName(toolkit)}`, url: d.url }],
      [{ text: "✅ I've connected", callback_data: `check:${d.connected_account_id}:${toolkit}:${goalKey}` }],
      [{ text: "⬅️ Back", callback_data: `goal:${goalKey}` }],
    ],
  };
  const sent = await sendCard(chatId, appLogoUrl(toolkit), caption, markup);
  if (sent?.message_id && d.connected_account_id) {
    pendingConnections.set(d.connected_account_id, {
      chatId,
      messageId: sent.message_id,
      tenantId,
      goal: goalKey,
      toolkit,
      photo: true,
      startedAt: Date.now(),
    });
  }
}

async function onConnected(p, caId) {
  const key = `ca:${caId}`;
  if (handledConnections.has(key)) return;
  handledConnections.add(key);
  pendingConnections.delete(caId);
  if (handledConnections.size > 500) {
    const first = handledConnections.values().next().value;
    handledConnections.delete(first);
  }
  const label = toolkitName(p.toolkit);
  const doneText = `✅ ${label} is connected. Your Bulb team can use it now.`;
  if (p.photo) await editCaption(p.chatId, p.messageId, doneText, { inline_keyboard: [] });
  else await editMessage(p.chatId, p.messageId, doneText, { inline_keyboard: [] });
  const goal = goalByKey(p.goal);
  const active = await activeToolkits(p.tenantId);
  const remaining = goal ? goal.apps.filter((a) => !a.soon && !active.has(a.toolkit)) : [];
  const text = remaining.length
    ? `Connect another account for ${goal.title}, or tap Done when you're ready:`
    : `All set for ${goal.title}. Tap Done to get started.`;
  await sendRich(p.chatId, text, await appsKeyboard(p.tenantId, p.goal));
}

let pollingConnections = false;
async function pollConnections() {
  if (pollingConnections || pendingConnections.size === 0) return;
  pollingConnections = true;
  try {
    const now = Date.now();
    for (const [caId, p] of pendingConnections) {
      if (now - p.startedAt > 15 * 60 * 1000) {
        pendingConnections.delete(caId);
        continue;
      }
      try {
        const d = await composio(p.tenantId, "GET", `/connection/${caId}`);
        if (d.status === "ACTIVE") {
          await onConnected(p, caId);
        } else if (["FAILED", "EXPIRED", "REVOKED"].includes(d.status)) {
          pendingConnections.delete(caId);
          const failText = `${toolkitName(p.toolkit)} didn't connect (${d.status.toLowerCase()}). Tap below to try again.`;
          const retryMarkup = { inline_keyboard: [[{ text: "🔁 Try again", callback_data: `app:${p.goal}:${p.toolkit}` }]] };
          if (p.photo) await editCaption(p.chatId, p.messageId, failText, retryMarkup);
          else await editMessage(p.chatId, p.messageId, failText, retryMarkup);
        }
      } catch (error) {
        log("connection poll failed", { ca: caId, error: String(error) });
      }
    }
  } finally {
    pollingConnections = false;
  }
}

async function handleCallback(cb) {
  const data = cb.data || "";
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const tgUser = cb.from;
  if (!chatId || !tgUser) return;
  const tenant = provisionTenant(tgUser);
  const tgId = String(tgUser.id);
  touchUser.run(tgUser.username ?? null, [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ").trim(), Date.now(), tgId);
  const parts = data.split(":");
  const kind = parts[0];

  if (kind === "goal") {
    const goalKey = parts[1];
    const goal = goalByKey(goalKey);
    await answerCallback(cb.id);
    if (!goal) return;
    markWelcomed.run(tgId);
    setGoal.run(goalKey, tgId);
    if (goal.key === "agents") {
      await sendRich(chatId, goal.intro, agentsKeyboard());
      return;
    }
    if (goal.apps.length) await sendCard(chatId, goalGridUrl(goalKey), goal.intro, await appsKeyboard(tenant.bot_id, goalKey));
    else await sendRich(chatId, goal.intro, await appsKeyboard(tenant.bot_id, goalKey));
    return;
  }

  if (kind === "app") {
    const [, goalKey, toolkit] = parts;
    const goal = goalByKey(goalKey);
    const app = goal?.apps.find((a) => a.toolkit === toolkit);
    await answerCallback(cb.id);
    if (!app) return;
    try {
      const d = await composio(tenant.bot_id, "POST", "/connect", { toolkit });
      if (d.connected) {
        await sendRich(chatId, `✅ ${app.label} is already connected.`, await appsKeyboard(tenant.bot_id, goalKey));
        return;
      }
      if (d.needs_fields?.length) {
        const f = d.needs_fields[0];
        pendingFields.set(String(tgUser.id), { goalKey, toolkit, fields: d.needs_fields, label: app.label });
        await sendRich(
          chatId,
          `To connect ${app.label}, I need one detail from you:\n\n${f.display}${f.description ? ` — ${f.description}` : ""}\n\nJust reply with it here and I'll send your sign-in link.`,
        );
        return;
      }
      if (d.needs_custom || !d.url) {
        await sendRich(chatId, app.note || `${app.label} can't be connected with one tap yet.`, await appsKeyboard(tenant.bot_id, goalKey));
        return;
      }
      await sendConnectCard(chatId, tenant.bot_id, goalKey, toolkit, app, d);
    } catch (error) {
      log("connect link failed", { tenant: tenant.bot_id, toolkit, error: String(error) });
      await sendRich(chatId, "I couldn't create that sign-in link just now. Tap the app again in a moment.");
    }
    return;
  }

  if (kind === "check") {
    const [, caId, toolkit, goalKey] = parts;
    const p = pendingConnections.get(caId) || {
      chatId,
      messageId,
      tenantId: tenant.bot_id,
      goal: goalKey,
      toolkit,
      startedAt: Date.now(),
    };
    try {
      const d = await composio(tenant.bot_id, "GET", `/connection/${caId}`);
      if (d.status === "ACTIVE") {
        await answerCallback(cb.id, "Connected ✅");
        await onConnected(p, caId);
      } else {
        await answerCallback(cb.id, `Not finished yet (${String(d.status || "pending").toLowerCase()}) — complete the sign-in, then tap again.`);
      }
    } catch (error) {
      log("check connection failed", { ca: caId, error: String(error) });
      await answerCallback(cb.id, "Couldn't check that just now — try again in a moment.");
    }
    return;
  }

  if (kind === "connected") {
    await answerCallback(cb.id, "Already connected ✅");
    return;
  }

  if (kind === "approve" || kind === "deny") {
    const id = parts[1];
    const approved = kind === "approve";
    await answerCallback(cb.id, approved ? "Approved ✅" : "Noted");
    try {
      const r = await fetch(COMPOSIO_PROXY + "/approval", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${COMPOSIO_ADMIN}`,
          "X-Bulb-Tenant": tenant.bot_id,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ id, decision: approved ? "APPROVED" : "DENIED" }),
        signal: AbortSignal.timeout(8000),
      });
      const d = await r.json().catch(() => ({}));
      const label = d?.approval?.tool || "that step";
      if (approved) {
        await editMessage(chatId, messageId, `✅ Go ahead with ${label}.`, { inline_keyboard: [] });
        appendIncoming(tenant, `Yes, approved — go ahead with ${label}.`);
      } else {
        await editMessage(chatId, messageId, "Got it — I won't do that.", { inline_keyboard: [] });
        appendIncoming(tenant, `No — they said don't do ${label}.`);
      }
      startTyping(chatId);
    } catch (error) {
      log("approval callback failed", { error: String(error) });
    }
    return;
  }

  if (kind === "soon") {
    const [, goalKey, toolkit] = parts;
    const goal = goalByKey(goalKey);
    const app = goal?.apps.find((a) => a.toolkit === toolkit);
    await answerCallback(cb.id, "Coming soon");
    if (app?.note) await sendRich(chatId, app.note, await appsKeyboard(tenant.bot_id, goalKey));
    return;
  }

  if (kind === "done") {
    const goalKey = parts[1];
    await answerCallback(cb.id);
    setOnboarded.run(tgId);
    markWelcomed.run(tgId);
    const active = await activeToolkits(tenant.bot_id);
    const names = [...active].map(toolkitName).join(", ");
    if (active.size > 0) {
      await sendRich(chatId, `Perfect — your team is ready with ${names}. Let's get to work.`);
      appendIncoming(tenant, `I connected ${names}. Let's get started.`);
      startTyping(chatId);
    } else {
      await sendRich(chatId, "No problem — you can connect apps any time with /apps. What would you like to work on?");
    }
    return;
  }

  if (kind === "menu") {
    await answerCallback(cb.id);
    await sendRich(chatId, WELCOME, goalKeyboard());
    return;
  }

  await answerCallback(cb.id);
}

async function handleMessage(message) {
  if (!message.from || message.from.is_bot) return;
  const chat = message.chat;
  const tgUser = message.from;
  const tgId = String(tgUser.id);

  if (chat.type !== "private") {
    await sendText(chat.id, `Message me in a private chat: @${BOT_USERNAME}`);
    return;
  }

  const text = (message.text ?? message.caption ?? "").trim();
  const existingRow = getUser.get(tgId);
  const tenant = provisionTenant(tgUser);
  if (tenant.blocked) {
    await sendText(chat.id, "Your Bulb access is paused. Contact support to turn it back on.");
    return;
  }
  touchUser.run(tgUser.username ?? null, [tgUser.first_name, tgUser.last_name].filter(Boolean).join(" ").trim(), Date.now(), tgId);

  const waiting = pendingFields.get(tgId);
  if (waiting && text && !text.startsWith("/")) {
    pendingFields.delete(tgId);
    const field = waiting.fields[0];
    try {
      const d = await composio(tenant.bot_id, "POST", "/connect", {
        toolkit: waiting.toolkit,
        fields: { [field.key]: text },
      });
      if (d.url) {
        await sendConnectCard(chat.id, tenant.bot_id, waiting.goalKey, waiting.toolkit, { label: waiting.label }, d);
        return;
      }
      await sendRich(chat.id, "That didn't work — let's try again from the app menu.", goalKeyboard());
    } catch (error) {
      log("field connect failed", { toolkit: waiting.toolkit, error: String(error) });
      await sendRich(chat.id, "I couldn't create that sign-in link just now. Tap the app again in a moment.");
    }
    return;
  }

  if (text.startsWith("/")) {
    const command = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, "");
    if (command === "/start") {
      markWelcomed.run(tgId);
      await sendRich(chat.id, WELCOME, goalKeyboard());
      return;
    }
    if (command === "/apps") {
      markWelcomed.run(tgId);
      const savedGoal = getUser.get(tgId)?.goal;
      const goal = savedGoal ? goalByKey(savedGoal) : null;
      if (goal && goal.apps.length) {
        await sendRich(chat.id, goal.intro, await appsKeyboard(tenant.bot_id, savedGoal));
      } else {
        await sendRich(chat.id, "Which area do you want to connect apps for?", goalKeyboard());
      }
      return;
    }
    if (command === "/help") {
      await sendText(chat.id, HELP);
      return;
    }
    if (command === "/new") {
      const result = await controlCall(tenant.bot_id, "POST", "/turn-page", { note: "The person asked for a fresh conversation on Telegram." });
      await sendText(chat.id, result?.ok ? "Fresh page. What's next?" : "I couldn't reset right now — just keep going, I'll pick it up.");
      return;
    }
  }

  // First time this person ever messages Bulb: show the onboarding menu once.
  if (!existingRow && !getUser.get(tgId)?.welcomed) {
    markWelcomed.run(tgId);
    await sendRich(chat.id, WELCOME, goalKeyboard());
    const isGreeting = /^(hi|hey|hello|yo|sup|hola|start|good (morning|afternoon|evening))[!. ]*$/i.test(text);
    if (!text || isGreeting) return;
  }

  const files = await incomingFiles(message, tenant);
  if (!text && files.length === 0) {
    await sendText(chat.id, "Send me a message, a photo or a file and I'll take a look.");
    return;
  }

  // Simple per-user daily cap.
  const today = dayKey();
  const fresh = getUser.get(tgId);
  let dayCount = fresh.day === today ? fresh.day_count : 0;
  if (DAILY_LIMIT > 0 && dayCount >= DAILY_LIMIT) {
    await sendText(chat.id, "You've hit today's message limit. I'll be ready again tomorrow.");
    return;
  }
  dayCount += 1;
  bumpUsage.run(today, dayCount, tgId);

  const prompt = text || (files.length ? "(sent a file)" : "");
  appendIncoming(tenant, prompt, files);
  startTyping(chat.id);
}

async function pollTelegram() {
  let offset = Number(meta("tg_offset") || 0);
  let failingSince = 0;
  log("telegram polling started", { bot: `@${BOT_USERNAME}` });
  for (;;) {
    try {
      const updates = await tg("getUpdates", { offset, timeout: 10, allowed_updates: ["message", "callback_query"] }, 25000);
      if (failingSince) {
        log("telegram polling recovered", { down_ms: Date.now() - failingSince });
        failingSince = 0;
      }
      for (const update of updates) {
        offset = Math.max(offset, update.update_id + 1);
        setMetaValue("tg_offset", offset);
        if (update.message) {
          try {
            await handleMessage(update.message);
          } catch (error) {
            log("handle message failed", { error: String(error), update: update.update_id });
            if (update.message.chat?.id) {
              await sendText(update.message.chat.id, "Something went wrong on my side. Try again in a moment.").catch(() => {});
            }
          }
        }
        if (update.callback_query) {
          try {
            await handleCallback(update.callback_query);
          } catch (error) {
            log("handle callback failed", { error: String(error), update: update.update_id });
          }
        }
      }
    } catch (error) {
      if (!failingSince) failingSince = Date.now();
      if (error.code === 409) {
        log("telegram conflict: another process is polling this token", {});
        await sleep(5000);
      } else {
        const down = Date.now() - failingSince;
        log("telegram poll error", { error: String(error), cause: error?.cause?.code ?? error?.cause?.message, down_ms: down });
        await sleep(Math.min(30000, 2000 + Math.floor(down / 10000) * 2000));
      }
    }
  }
}

// Forward everything each tenant bot says in its terminal DM back to Telegram.
const watched = new Map();
function watchTenant(row) {
  watched.set(row.tg_id, { botId: row.bot_id, offset: Number(row.offset), chatId: row.tg_id, buf: "" });
}

for (const row of db.prepare("SELECT * FROM users").all()) watchTenant(row);

async function pumpTenants() {
  for (const [tgId, state] of watched) {
    const file = path.join(botDirOf(state.botId), "terminal", "platform.jsonl");
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      continue;
    }
    if (size <= state.offset) continue;
    let chunk;
    try {
      const fd = fs.openSync(file, "r");
      const length = size - state.offset;
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, state.offset);
      fs.closeSync(fd);
      chunk = buffer.toString("utf8");
    } catch (error) {
      log("read tenant file failed", { tg_id: tgId, error: String(error) });
      continue;
    }
    const lastNewline = chunk.lastIndexOf("\n");
    if (lastNewline < 0) continue;
    const complete = chunk.slice(0, lastNewline + 1);
    const consumed = Buffer.byteLength(complete);
    state.offset += consumed;
    setOffset.run(state.offset, tgId);
    for (const line of complete.split("\n")) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.person !== "bot") continue;
      if (record.type === "message" && typeof record.text === "string" && record.text.trim()) {
        stopTyping(state.chatId);
        await sendText(state.chatId, record.text);
      }
    }
  }
}

const LOCAL_API_PORT = Number(process.env.BULB_LOCAL_API_PORT || 18803);

async function localApiHandler(req, res) {
  const reply = (status, obj) => {
    const out = JSON.stringify(obj);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(out) });
    res.end(out);
  };
  try {
    if (req.method !== "POST") return reply(404, { error: "not found" });
    const path = (req.url || "/").split("?")[0];
    const auth = req.headers.authorization || "";
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }

    if (path === "/approval-request") {
      if (auth !== `Bearer ${COMPOSIO_ADMIN}`) return reply(401, { error: "unauthorized" });
      const tenantId = String(body.tenant || "");
      const chatId = Number(tenantId.replace(/^tg_/, ""));
      if (!getUser.get(String(chatId))) return reply(404, { error: "unknown tenant" });
      const text = `Before I do this: ${body.summary || body.tool}\n\nShould I go ahead?`;
      await sendRich(chatId, text, {
        inline_keyboard: [[
          { text: "✅ Yes, do it", callback_data: `approve:${body.id}` },
          { text: "❌ No", callback_data: `deny:${body.id}` },
        ]],
      });
      return reply(200, { ok: true });
    }

    if (path === "/connect-card") {
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      if (!token) return reply(401, { error: "unauthorized" });
      let who = null;
      try {
        const r = await fetch(COMPOSIO_PROXY + "/whoami", {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        });
        who = await r.json();
      } catch { /* ignore */ }
      if (!who?.tenant) return reply(401, { error: "unauthorized" });
      const tenantId = who.tenant;
      const chatId = Number(tenantId.replace(/^tg_/, ""));
      const toolkit = String(body.toolkit || "").replace(/[^a-z0-9_]/gi, "");
      if (!toolkit) return reply(400, { error: "toolkit required" });
      const goalKey = getUser.get(String(chatId))?.goal || "ads";
      const goal = goalByKey(goalKey);
      const app = goal?.apps.find((a) => a.toolkit === toolkit) || { label: toolkitName(toolkit) };
      const d = await composio(tenantId, "POST", "/connect", { toolkit });
      if (d.connected) {
        await sendRich(chatId, `✅ ${app.label} is already connected.`);
        return reply(200, { connected: true });
      }
      if (d.needs_fields?.length) {
        const f = d.needs_fields[0];
        pendingFields.set(String(chatId), { goalKey, toolkit, fields: d.needs_fields, label: app.label });
        await sendRich(chatId, `To connect ${app.label}, I need one detail:\n\n${f.display}${f.description ? ` — ${f.description}` : ""}\n\nJust reply with it here and I'll send your sign-in button.`);
        return reply(200, { needs_fields: true });
      }
      if (d.needs_custom || !d.url) {
        await sendRich(chatId, `${app.label} can't be connected with one tap yet.`);
        return reply(200, { needs_custom: true });
      }
      await sendConnectCard(chatId, tenantId, goalKey, toolkit, app, d);
      return reply(200, { ok: true, toolkit });
    }
    return reply(404, { error: "not found" });
  } catch (error) {
    log("local api error", { error: String(error) });
    return reply(500, { error: "internal error" });
  }
}

async function main() {
  for (const host of ["127.0.0.1", "172.17.0.1"]) {
    http.createServer((req, res) => localApiHandler(req, res)).listen(LOCAL_API_PORT, host);
  }
  log("local api listening", { port: LOCAL_API_PORT });

  // Keep watchers in sync with tenants provisioned at runtime.
  setInterval(() => {
    for (const row of db.prepare("SELECT * FROM users").all()) {
      if (!watched.has(row.tg_id)) watchTenant(row);
    }
  }, 3000);

  setInterval(() => {
    pollConnections().catch((error) => log("connection poller error", { error: String(error) }));
  }, 4000);

  const pumps = (async () => {
    for (;;) {
      try {
        await pumpTenants();
      } catch (error) {
        log("pump error", { error: String(error) });
      }
      await sleep(350);
    }
  })();

  await Promise.all([pollTelegram(), pumps]);
}

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

main().catch((error) => {
  log("fatal", { error: String(error), stack: error?.stack });
  process.exit(1);
});
