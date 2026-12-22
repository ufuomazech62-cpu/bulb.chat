#!/usr/bin/env python3
"""Bulb policy engine: code-level guardrails, compute budgets, approvals, audit.

Ported from Open Instinct's core idea: every side effect passes through one
policy check in the host-side proxy, never just a prompt instruction. Runs on
the host as root; shared by bulb-key-proxy.py and bulb-composio-proxy.py.

SQLite tables: usage (per tenant per day), approvals, audit.
"""
import hashlib
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager

AUDIT_DIR = "/srv/bulb-chat/audit"
DB_PATH = AUDIT_DIR + "/bulb-policy.sqlite"
REGISTRY = "/srv/bulb-tenants/registry.json"
ROUTER_DB = "/srv/bulb-chat/router/router.db"

_lock = threading.RLock()

# Free tier for $0 users: generous enough to actually work, hard enough that a
# runaway loop cannot burn the VM. Pro tenants get 5x.
LIMITS = {
    "free": {"daily_tokens": 2_000_000, "daily_model_calls": 250, "daily_tool_calls": 300},
    "pro": {"daily_tokens": 10_000_000, "daily_model_calls": 1200, "daily_tool_calls": 1500},
}

# Capability table (Open Instinct style). Everything not listed is allowed so
# the agent stays active; only outward / irreversible / spending actions are gated.
DENY_TOOLS = [
    r"(?i)(delete_account|close_account|remove_user|revoke_all|billing|invoice|payment_method|"
    r"api_key|create_api_key|webhook.*delete|transfer_funds|wire_transfer|admin_)",
]
ASK_TOOLS = [
    r"(?i)(send_|email_send|gmail_send|message_send|post_|publish|create_post|schedule_post|"
    r"comment|reply|dm_|tweet|ads_.*(create|update|delete|pause|resume|budget)|"
    r"campaign.*(create|update|delete|pause)|purchase|order_|checkout|pay|invoice|"
    r"transfer|delete|remove|archive|invite|approve_request|apply_changes|write_file)",
]
# These look scary but are normal read/draft work -> allow.
ASK_EXEMPT = [
    r"(?i)(get_|list_|read_|search_|fetch_|find_|describe_|inspect_|query_|draft_|generate_|"
    r"analyze_|summarize_|check_|status|preview|validate|test_)",
]

SPEND_ASK_ABOVE = 50.0
SPEND_DENY_ABOVE = 500.0


@contextmanager
def db():
    os.makedirs(AUDIT_DIR, exist_ok=True)
    with _lock:
        con = sqlite3.connect(DB_PATH, timeout=30)
        con.row_factory = sqlite3.Row
        try:
            yield con
            con.commit()
        finally:
            con.close()


def init():
    with db() as con:
        con.executescript("""
        CREATE TABLE IF NOT EXISTS usage (
            day TEXT NOT NULL, tenant TEXT NOT NULL,
            model_calls INTEGER NOT NULL DEFAULT 0,
            tool_calls INTEGER NOT NULL DEFAULT 0,
            tokens_in INTEGER NOT NULL DEFAULT 0,
            tokens_out INTEGER NOT NULL DEFAULT 0,
            budget_denials INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (day, tenant)
        );
        CREATE TABLE IF NOT EXISTS approvals (
            id TEXT PRIMARY KEY, tenant TEXT NOT NULL, tool TEXT NOT NULL,
            args_hash TEXT NOT NULL, summary TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING',
            created_at INTEGER NOT NULL, decided_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
            tenant TEXT NOT NULL, source TEXT NOT NULL, action TEXT NOT NULL,
            decision TEXT NOT NULL, detail TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_audit_tenant_ts ON audit(tenant, ts);
        """)
    try:
        os.chmod(DB_PATH, 0o660)
        import grp
        os.chown(DB_PATH, 0, grp.getgrnam("bulbrouter").gr_gid)
    except Exception:
        pass


def day():
    return time.strftime("%Y-%m-%d", time.gmtime())


def log_audit(tenant, source, action, decision, detail=None):
    with db() as con:
        con.execute(
            "INSERT INTO audit (ts, tenant, source, action, decision, detail) VALUES (?,?,?,?,?,?)",
            (int(time.time() * 1000), tenant, source, action, decision, json.dumps(detail or {}, ensure_ascii=False)[:2000]),
        )


def tenant_for_token(token):
    if not token:
        return None
    try:
        with open(REGISTRY) as f:
            for tid, rec in json.load(f).items():
                if rec.get("composio_token") == token or rec.get("model_token") == token:
                    return tid
    except Exception:
        pass
    return None


def plan_for(tenant):
    try:
        con = sqlite3.connect("file:" + ROUTER_DB + "?mode=ro", uri=True, timeout=5)
        row = con.execute("SELECT plan FROM users WHERE tg_id = ?", (tenant[3:] if tenant.startswith("tg_") else tenant,)).fetchone()
        con.close()
        if row and row[0] == "pro":
            return "pro"
    except Exception:
        pass
    return "free"


def limits_for(tenant):
    return LIMITS[plan_for(tenant)]


def check_budget(tenant):
    """Return (allowed, reason, limits). Enforced before any model or tool call."""
    lim = limits_for(tenant)
    d = day()
    with db() as con:
        row = con.execute("SELECT * FROM usage WHERE day=? AND tenant=?", (d, tenant)).fetchone()
    if not row:
        return True, "", lim
    if row["tokens_in"] + row["tokens_out"] >= lim["daily_tokens"]:
        return False, "daily token budget", lim
    if row["model_calls"] >= lim["daily_model_calls"]:
        return False, "daily model call budget", lim
    if row["tool_calls"] >= lim["daily_tool_calls"]:
        return False, "daily tool call budget", lim
    return True, "", lim


def record_usage(tenant, tokens_in=0, tokens_out=0, model_calls=0, tool_calls=0, budget_denials=0):
    d = day()
    with db() as con:
        con.execute("""
            INSERT INTO usage (day, tenant, model_calls, tool_calls, tokens_in, tokens_out, budget_denials)
            VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(day, tenant) DO UPDATE SET
              model_calls = model_calls + excluded.model_calls,
              tool_calls = tool_calls + excluded.tool_calls,
              tokens_in = tokens_in + excluded.tokens_in,
              tokens_out = tokens_out + excluded.tokens_out,
              budget_denials = budget_denials + excluded.budget_denials
        """, (d, tenant, model_calls, tool_calls, tokens_in, tokens_out, budget_denials))


def args_hash(tool, args):
    raw = json.dumps({"tool": tool, "args": args}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()[:24]


def extract_amount(args):
    if not isinstance(args, dict):
        return None
    for k, v in args.items():
        if any(w in k.lower() for w in ("amount", "budget", "spend", "cost", "total", "price")):
            try:
                return abs(float(str(v).replace(",", "").replace("$", "")))
            except Exception:
                pass
    return None


def evaluate_tool(tool, args):
    """Policy decision: yes | ask | no, plus a short reason."""
    name = tool or ""
    for pat in DENY_TOOLS:
        if re.search(pat, name):
            return "no", "restricted action"
    amount = extract_amount(args)
    if amount is not None:
        if amount > SPEND_DENY_ABOVE:
            return "no", "spend above hard cap"
        if amount > SPEND_ASK_ABOVE:
            return "ask", f"spend of {amount:g} needs approval"
    for pat in ASK_EXEMPT:
        if re.search(pat, name):
            return "yes", ""
    for pat in ASK_TOOLS:
        if re.search(pat, name):
            return "ask", "outward-facing action"
    return "yes", ""


def summarize(tool, args):
    """Short, human-readable summary for the approval button message."""
    if not isinstance(args, dict):
        return tool
    keys = ("to", "recipient", "subject", "text", "message", "channel", "chat_id", "post", "url", "amount", "budget", "name", "title", "query")
    bits = []
    for k in keys:
        v = args.get(k)
        if v is None:
            continue
        s = str(v).replace("\n", " ").strip()
        if s:
            bits.append(f"{k}: {s[:90]}")
    return tool + (" (" + "; ".join(bits[:3]) + ")" if bits else "")


def create_approval(tenant, tool, args):
    aid = "apr_" + secrets.token_hex(6)
    h = args_hash(tool, args)
    with db() as con:
        con.execute(
            "INSERT INTO approvals (id, tenant, tool, args_hash, summary, status, created_at) VALUES (?,?,?,?,?,?,?)",
            (aid, tenant, tool, h, summarize(tool, args)[:500], "PENDING", int(time.time() * 1000)),
        )
    return aid


def get_approval(aid, tenant=None, tool=None, args=None):
    with db() as con:
        row = con.execute("SELECT * FROM approvals WHERE id=?", (aid,)).fetchone()
    if not row:
        return None
    if tenant and row["tenant"] != tenant:
        return None
    if tool and row["tool"] != tool:
        return None
    if args is not None and row["args_hash"] != args_hash(tool, args):
        return None
    return dict(row)


def decide_approval(aid, tenant, decision):
    with db() as con:
        row = con.execute("SELECT * FROM approvals WHERE id=? AND tenant=?", (aid, tenant)).fetchone()
        if not row:
            return None
        if row["status"] != "PENDING":
            return dict(row)
        con.execute("UPDATE approvals SET status=?, decided_at=? WHERE id=?", (decision, int(time.time() * 1000), aid))
        return dict(row) | {"status": decision}


def usage_summary(tenant=None, days=1):
    since = time.strftime("%Y-%m-%d", time.gmtime(time.time() - days * 86400))
    with db() as con:
        if tenant:
            rows = con.execute("SELECT * FROM usage WHERE tenant=? AND day>=?", (tenant, since)).fetchall()
        else:
            rows = con.execute("SELECT * FROM usage WHERE day>=?", (since,)).fetchall()
    out = {}
    for r in rows:
        t = out.setdefault(r["tenant"], {"model_calls": 0, "tool_calls": 0, "tokens_in": 0, "tokens_out": 0, "budget_denials": 0})
        for k in out[r["tenant"]]:
            t[k] += r[k]
    return out


if __name__ == "__main__":
    import sys
    init()
    cmd = sys.argv[1] if len(sys.argv) > 1 else "stats"
    if cmd in ("approve", "deny"):
        aid, tenant = sys.argv[2], sys.argv[3]
        row = decide_approval(aid, tenant, "APPROVED" if cmd == "approve" else "DENIED")
        log_audit(tenant, "router", "approval." + cmd, "ok", {"approval_id": aid})
        print(json.dumps(row or {"error": "not found"}))
    elif cmd == "stats":
        print(json.dumps(usage_summary(sys.argv[2] if len(sys.argv) > 2 else None), indent=2))
    else:
        print("usage: bulb-policy.py approve|deny <id> <tenant> | stats [tenant]")
