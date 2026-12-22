#!/usr/bin/env node
// Small ops CLI for the Bulb multi-tenant router database.
// Usage: node admin.mjs <list|show <tg_id>|block <tg_id>|unblock <tg_id>|plan <tg_id> <name>>
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.env.ROUTER_DB || "/srv/bulb-chat/router/router.db");
const [command, ...args] = process.argv.slice(2);

function printRows(rows) {
  if (!rows.length) {
    console.log("(no tenants)");
    return;
  }
  console.table(rows);
}

switch (command) {
  case "list": {
    const rows = db
      .prepare(
        "SELECT tg_id, username, first_name, bot_id, plan, blocked, msg_count, day, day_count, datetime(created_at/1000,'unixepoch') AS created, datetime(last_seen_at/1000,'unixepoch') AS last_seen FROM users ORDER BY created_at DESC",
      )
      .all();
    printRows(rows);
    break;
  }
  case "show": {
    const row = db.prepare("SELECT * FROM users WHERE tg_id = ?").get(args[0]);
    console.log(row ? row : "not found");
    break;
  }
  case "block":
  case "unblock": {
    const value = command === "block" ? 1 : 0;
    const result = db.prepare("UPDATE users SET blocked = ? WHERE tg_id = ?").run(value, args[0]);
    console.log(result.changes ? `${command}ed ${args[0]}` : "not found");
    break;
  }
  case "plan": {
    const result = db.prepare("UPDATE users SET plan = ? WHERE tg_id = ?").run(args[1], args[0]);
    console.log(result.changes ? `plan for ${args[0]} set to ${args[1]}` : "not found");
    break;
  }
  default:
    console.log("usage: admin.mjs <list|show <tg_id>|block <tg_id>|unblock <tg_id>|plan <tg_id> <name>>");
}
