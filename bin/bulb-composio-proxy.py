#!/usr/bin/env python3
"""Host-side Composio proxy for Bulb.

Holds the real Composio API key and scopes every call to the calling tenant's
Composio user_id (bulb:<tg_id>). Tenants authenticate with a per-tenant token
from /srv/bulb-tenants/registry.json; the router authenticates with the admin
token from the secrets file and passes X-Bulb-Tenant.
"""
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, "/usr/local/bin")
import bulb_policy as policy

policy.init()

SECRETS_FILE = "/srv/bulb-chat/.pots/secrets/composio.env"
REGISTRY_FILE = "/srv/bulb-tenants/registry.json"
BASE = "https://backend.composio.dev"
HOSTS = ["127.0.0.1", "172.17.0.1"]
PORT = 18802

_lock = threading.Lock()
_cache = {"secrets": None, "secrets_mtime": 0, "registry": {}, "registry_mtime": 0,
          "auth_configs": None, "auth_configs_at": 0, "toolkits": None, "toolkits_at": 0}


def secrets():
    mtime = os.stat(SECRETS_FILE).st_mtime_ns
    if _cache["secrets"] is None or mtime != _cache["secrets_mtime"]:
        out = {}
        with open(SECRETS_FILE) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
        _cache["secrets"] = out
        _cache["secrets_mtime"] = mtime
    return _cache["secrets"]


def registry():
    try:
        mtime = os.stat(REGISTRY_FILE).st_mtime_ns
    except OSError:
        return {}
    if mtime != _cache["registry_mtime"]:
        try:
            with open(REGISTRY_FILE) as f:
                _cache["registry"] = json.load(f)
            _cache["registry_mtime"] = mtime
        except Exception:
            pass
    return _cache["registry"]


def tenant_from_token(token):
    if not token:
        return None
    for tid, rec in registry().items():
        if rec.get("composio_token") and rec["composio_token"] == token:
            return tid
    return None


def comp(method, path, body=None, params=None, timeout=120):
    url = BASE + path
    if params:
        clean = {k: v for k, v in params.items() if v is not None}
        if clean:
            url += "?" + urllib.parse.urlencode(clean, doseq=True)
    data = json.dumps(body).encode() if body is not None else None
    headers = {"x-api-key": secrets()["COMPOSIO_API_KEY"], "accept": "application/json"}
    if data is not None:
        headers["content-type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"error": {"message": raw.decode("utf-8", "replace")[:500]}}


def resolve_location(url, max_hops=4):
    """Follow 3xx Location headers without redirecting, to reach the provider's own auth page."""
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    opener = urllib.request.build_opener(NoRedirect)
    cur = url
    for _ in range(max_hops):
        host = (urllib.parse.urlparse(cur).hostname or "").lower()
        if not host or "composio.dev" not in host:
            return cur
        req = urllib.request.Request(cur, headers={"user-agent": "Mozilla/5.0"})
        try:
            with opener.open(req, timeout=30) as r:
                loc = r.headers.get("location")
                if not loc:
                    return cur
                cur = urllib.parse.urljoin(cur, loc)
        except urllib.error.HTTPError as e:
            if 300 <= e.code < 400 and e.headers.get("location"):
                cur = urllib.parse.urljoin(cur, e.headers["location"])
            else:
                return cur
    return cur


def missing_fields_from_error(data):
    msg = ((data.get("error") or {}).get("message") or "") if isinstance(data, dict) else ""
    if "Missing required fields" not in msg:
        return []
    part = msg.split("Missing required fields:", 1)[1]
    out = []
    for m in re.finditer(r"([A-Za-z0-9 _-]+?)\s*\(([^)]*)\)", part):
        display = m.group(1).strip(" :,")
        key = re.sub(r"[^a-z0-9]+", "_", display.lower()).strip("_")
        out.append({"key": key, "display": display, "description": m.group(2).strip()})
    return out


def custom_auth_config(toolkit):
    """Own OAuth app credentials configured for this toolkit (consent screen says Bulb)."""
    for a in auth_configs():
        if (a.get("toolkit") or {}).get("slug") != toolkit:
            continue
        if a.get("status", "ENABLED") != "ENABLED" or a.get("is_composio_managed"):
            continue
        creds = a.get("credentials") or {}
        if creds.get("client_id") and creds.get("client_secret"):
            return a["id"]
    return None


def initiate_direct(ac_id, uid, callback_url):
    """Direct provider OAuth URL using our own OAuth app (skips Composio's hosted page)."""
    status, data = comp("POST", "/api/v3.1/connected_accounts", body={
        "auth_config": {"id": ac_id},
        "connection": {
            "user_id": uid,
            "callback_url": callback_url,
            "state": {"authScheme": "OAUTH2", "val": {"status": "INITIALIZING", "long_redirect_url": True}},
        },
    })
    if status >= 400:
        return None, None, (data.get("error") or data)
    conn = (data.get("connectionData") or {}).get("val") or {}
    url = conn.get("redirectUrl") or conn.get("redirect_url") or data.get("redirect_url")
    return url, data.get("id"), None


def link_direct_url(link_token, fields=None):
    """Resolve a managed OAuth link to the provider's own sign-in URL (no Composio page)."""
    status, data = comp("POST", "/api/v3.1/internal/connected_accounts/link/" + urllib.parse.quote(link_token),
                        body={"input": fields or {}})
    if status >= 400:
        return None, data
    short = data.get("redirect_url")
    if not short:
        return None, data
    return resolve_location(short), data


def notify_router_approval(tenant, aid, summary, tool):
    """Ask the router to send the person an Approve / No button in Telegram."""
    try:
        body = json.dumps({"tenant": tenant, "id": aid, "summary": summary, "tool": tool}).encode()
        req = urllib.request.Request(
            "http://127.0.0.1:18803/approval-request",
            data=body,
            headers={
                "content-type": "application/json",
                "authorization": "Bearer " + secrets().get("BULB_COMPOSIO_ADMIN_TOKEN", ""),
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            r.read()
    except Exception as e:
        print("approval notify failed:", e, flush=True)


def list_connections(uid):
    status, data = comp("GET", "/api/v3.1/connected_accounts", params={"user_ids": uid, "limit": 100})
    if status >= 400:
        return []
    out = []
    for c in data.get("items", []):
        out.append({
            "id": c.get("id"),
            "toolkit": (c.get("toolkit") or {}).get("slug"),
            "status": c.get("status"),
            "created_at": c.get("created_at"),
            "updated_at": c.get("updated_at"),
        })
    return out


def auth_configs(force=False):
    now = time.time()
    if not force and _cache["auth_configs"] is not None and now - _cache["auth_configs_at"] < 300:
        return _cache["auth_configs"]
    items = []
    status, data = comp("GET", "/api/v3.1/auth_configs", params={"limit": 100})
    if status < 400:
        items = data.get("items", [])
    _cache["auth_configs"] = items
    _cache["auth_configs_at"] = now
    return items


def ensure_auth_config(toolkit):
    items = auth_configs()
    candidates = [a for a in items if (a.get("toolkit") or {}).get("slug") == toolkit and a.get("status", "ENABLED") == "ENABLED"]
    managed = [a for a in candidates if a.get("is_composio_managed")]
    if managed:
        return managed[0]["id"], None
    if candidates:
        return candidates[0]["id"], None
    status, data = comp("POST", "/api/v3.1/auth_configs",
                        body={"toolkit": {"slug": toolkit}, "auth_scheme": "OAUTH2", "is_composio_managed": True})
    if status < 400 and data.get("auth_config"):
        _cache["auth_configs"] = None
        return data["auth_config"]["id"], None
    return None, (data.get("error") or data)


def toolkits():
    now = time.time()
    if _cache["toolkits"] is not None and now - _cache["toolkits_at"] < 3600:
        return _cache["toolkits"]
    status, data = comp("GET", "/api/v3/toolkits", params={"limit": 1000}, timeout=60)
    items = data.get("items", []) if status < 400 else []
    out = []
    for t in items:
        meta = t.get("meta") or {}
        out.append({
            "slug": t.get("slug"),
            "name": t.get("name"),
            "description": meta.get("description") or "",
            "logo": meta.get("logo") or "",
            "categories": [c.get("name") for c in (meta.get("categories") or [])],
        })
    if out:
        _cache["toolkits"] = out
        _cache["toolkits_at"] = now
    return _cache["toolkits"] or []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def json_reply(self, status, obj):
        out = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def auth(self):
        token = ""
        auth = self.headers.get("authorization") or ""
        if auth.lower().startswith("bearer "):
            token = auth[7:].strip()
        if token and token == secrets().get("BULB_COMPOSIO_ADMIN_TOKEN"):
            tid = (self.headers.get("x-bulb-tenant") or "").strip()
            if tid:
                return tid
        tid = tenant_from_token(token)
        return tid

    def body_json(self):
        n = int(self.headers.get("content-length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def route(self, method):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/health":
            return self.json_reply(200, {"ok": True})

        tid = self.auth()
        if not tid:
            return self.json_reply(401, {"error": "unauthorized"})
        uid = "bulb:" + tid

        if method == "GET" and path == "/whoami":
            return self.json_reply(200, {"tenant": tid, "user_id": uid, "connections": list_connections(uid)})

        if method == "GET" and path == "/connections":
            conns = list_connections(uid)
            tk = (query.get("toolkit") or [None])[0]
            if tk:
                conns = [c for c in conns if c["toolkit"] == tk]
            return self.json_reply(200, {"connections": conns})

        if method == "GET" and path == "/apps":
            q = ((query.get("query") or [""])[0]).strip().lower()
            limit = int((query.get("limit") or ["60"])[0])
            items = toolkits()
            if q:
                items = [t for t in items if q in (t["slug"] or "").lower() or q in (t["name"] or "").lower() or q in (t["description"] or "").lower()]
            return self.json_reply(200, {"apps": items[:limit], "total": len(items)})

        if method == "GET" and path.startswith("/connection/"):
            ca_id = path.split("/", 2)[2]
            status, data = comp("GET", "/api/v3.1/connected_accounts/" + urllib.parse.quote(ca_id))
            if status >= 400:
                return self.json_reply(status, {"error": data.get("error") or data})
            if data.get("user_id") != uid:
                return self.json_reply(403, {"error": "not your connection"})
            return self.json_reply(200, {
                "id": data.get("id"),
                "toolkit": (data.get("toolkit") or {}).get("slug"),
                "status": data.get("status"),
                "user_id": data.get("user_id"),
            })

        if method == "POST" and path == "/connect":
            body = self.body_json()
            toolkit = str(body.get("toolkit") or "").strip()
            if not toolkit:
                return self.json_reply(400, {"error": "toolkit required"})
            conns = list_connections(uid)
            active = [c for c in conns if c["toolkit"] == toolkit and c["status"] == "ACTIVE"]
            if active:
                return self.json_reply(200, {"connected": True, "toolkit": toolkit, "account": active[0]})
            callback_url = secrets().get("COMPOSIO_CALLBACK_URL", "https://chat.bulb.advybe.space/connected/")
            fields = body.get("fields") or {}

            # Preferred: our own OAuth app -> direct provider URL, consent screen says Bulb.
            own_ac = custom_auth_config(toolkit)
            if own_ac:
                url, ca_id, err = initiate_direct(own_ac, uid, callback_url)
                if url:
                    return self.json_reply(200, {
                        "connected": False,
                        "toolkit": toolkit,
                        "url": url,
                        "connected_account_id": ca_id,
                        "direct": True,
                    })

            ac_id, err = ensure_auth_config(toolkit)
            if not ac_id:
                return self.json_reply(200, {"connected": False, "needs_custom": True, "toolkit": toolkit,
                                             "message": "This app needs your own developer app credentials before it can connect."})
            status, data = comp("POST", "/api/v3.1/connected_accounts/link", body={
                "auth_config_id": ac_id,
                "user_id": uid,
                "callback_url": callback_url,
            })
            if status >= 400:
                return self.json_reply(status, {"error": data.get("error") or data})
            ca_id = data.get("connected_account_id")
            direct, res = link_direct_url(data.get("link_token"), fields)
            if direct and "composio.dev" not in (urllib.parse.urlparse(direct).hostname or "").lower():
                return self.json_reply(200, {
                    "connected": False,
                    "toolkit": toolkit,
                    "url": direct,
                    "connected_account_id": ca_id,
                    "expires_at": data.get("expires_at"),
                    "direct": True,
                })
            need = missing_fields_from_error(res)
            if need:
                return self.json_reply(200, {
                    "connected": False,
                    "toolkit": toolkit,
                    "needs_fields": need,
                    "connected_account_id": ca_id,
                })
            return self.json_reply(200, {
                "connected": False,
                "toolkit": toolkit,
                "url": data.get("redirect_url"),
                "connected_account_id": ca_id,
                "expires_at": data.get("expires_at"),
            })

        if method == "GET" and path == "/tools":
            params = {"limit": int((query.get("limit") or ["20"])[0])}
            if query.get("toolkit"):
                params["toolkit_slug"] = query["toolkit"][0]
            if query.get("query"):
                params["query"] = query["query"][0]
            status, data = comp("GET", "/api/v3.1/tools", params=params)
            if status >= 400:
                return self.json_reply(status, {"error": data.get("error") or data})
            tools = [{
                "slug": t.get("slug"),
                "name": t.get("name"),
                "description": (t.get("description") or "")[:400],
                "toolkit": (t.get("toolkit") or {}).get("slug"),
            } for t in data.get("items", [])]
            return self.json_reply(200, {"tools": tools, "total": data.get("total_items")})

        if method == "GET" and path.startswith("/tool/"):
            slug = urllib.parse.unquote(path.split("/", 2)[2])
            status, data = comp("GET", "/api/v3.1/tools/" + urllib.parse.quote(slug))
            if status >= 400:
                return self.json_reply(status, {"error": data.get("error") or data})
            return self.json_reply(200, {
                "slug": data.get("slug"),
                "name": data.get("name"),
                "description": data.get("description"),
                "toolkit": (data.get("toolkit") or {}).get("slug"),
                "input_parameters": data.get("input_parameters"),
            })

        if method == "POST" and path == "/approval":
            if not self.headers.get("authorization", "").endswith(secrets().get("BULB_COMPOSIO_ADMIN_TOKEN", "")):
                return self.json_reply(401, {"error": "unauthorized"})
            body = self.body_json()
            aid = str(body.get("id") or "")
            decision = str(body.get("decision") or "").upper()
            if decision not in ("APPROVED", "DENIED"):
                return self.json_reply(400, {"error": "decision must be APPROVED or DENIED"})
            row = policy.decide_approval(aid, tid, decision)
            policy.log_audit(tid, "router", "approval." + decision.lower(), "ok", {"approval_id": aid, "tool": (row or {}).get("tool")})
            return self.json_reply(200, {"ok": True, "approval": row})

        if method == "POST" and path == "/execute":
            body = self.body_json()
            tool = str(body.get("tool") or "").strip()
            if not tool:
                return self.json_reply(400, {"error": "tool required"})
            args = body.get("arguments") or {}
            allowed, reason, _ = policy.check_budget(tid)
            if not allowed:
                policy.record_usage(tid, budget_denials=1)
                policy.log_audit(tid, "composio", tool, "budget_deny", {"reason": reason})
                return self.json_reply(429, {"successful": False, "approval_required": False,
                                             "error": {"message": "Daily usage limit reached. I'll pick this back up tomorrow."}})
            decision, why = policy.evaluate_tool(tool, args)
            if decision == "no":
                policy.log_audit(tid, "composio", tool, "deny", {"reason": why, "args": args})
                return self.json_reply(403, {"successful": False, "error": {"message": "That action isn't allowed."}})
            if decision == "ask":
                ap = policy.get_approval(body.get("approval_id"), tenant=tid, tool=tool, args=args)
                if not ap or ap["status"] != "APPROVED":
                    if ap and ap["status"] == "DENIED":
                        policy.log_audit(tid, "composio", tool, "denied_by_user", {"reason": why})
                        return self.json_reply(403, {"successful": False, "error": {"message": "They said no. Don't do that."}})
                    aid = policy.create_approval(tid, tool, args)
                    summary = policy.summarize(tool, args)
                    policy.log_audit(tid, "composio", tool, "ask", {"approval_id": aid, "reason": why, "summary": summary})
                    notify_router_approval(tid, aid, summary, tool)
                    return self.json_reply(409, {"successful": False, "approval_required": True, "approval_id": aid,
                                                 "error": {"message": "Waiting for their yes before I do that. I've sent them a button — don't repeat this action until they approve."}})
                policy.log_audit(tid, "composio", tool, "approved", {"approval_id": ap["id"], "reason": why})
            else:
                policy.log_audit(tid, "composio", tool, "allow", {"args": args})
            policy.record_usage(tid, tool_calls=1)
            status, data = comp("POST", "/api/v3.1/tools/execute/" + urllib.parse.quote(tool), body={
                "user_id": uid,
                "arguments": args,
            }, timeout=180)
            if status >= 400:
                return self.json_reply(status, {"successful": False, "error": data.get("error") or data})
            return self.json_reply(200, data)

        return self.json_reply(404, {"error": "not found"})


def serve(host):
    ThreadingHTTPServer((host, PORT), Handler).serve_forever()


if __name__ == "__main__":
    threads = [threading.Thread(target=serve, args=(h,), daemon=True) for h in HOSTS]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
