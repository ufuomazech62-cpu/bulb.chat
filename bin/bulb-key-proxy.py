#!/usr/bin/env python3
"""Host-side model key proxy. Tenants only ever see a dummy key + this local URL.

Routes each request to the upstream provider that owns the requested model id,
using the real API key from /srv/bulb-chat/.pi/agent/models.json.
"""
import json
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, "/usr/local/bin")
import bulb_policy as policy

policy.init()

KEY_FILE = "/srv/bulb-chat/.pi/agent/models.json"
HOSTS = ["127.0.0.1", "172.17.0.1"]
PORT = 18800
_cache = {"mtime": 0, "providers": {}, "by_model": {}}


def catalog():
    try:
        mtime = __import__("os").stat(KEY_FILE).st_mtime_ns
    except OSError:
        return _cache["providers"], _cache["by_model"]
    if mtime == _cache["mtime"] and _cache["providers"]:
        return _cache["providers"], _cache["by_model"]
    with open(KEY_FILE) as f:
        providers = json.load(f)["providers"]
    by_model = {}
    for name, p in providers.items():
        for m in p.get("models", []):
            by_model[m["id"]] = (name, p)
    _cache.update(mtime=mtime, providers=providers, by_model=by_model)
    return providers, by_model


def resolve(body, path):
    providers, by_model = catalog()
    provider = None
    if body:
        try:
            model = json.loads(body.decode()).get("model")
            if model and model in by_model:
                provider = by_model[model][1]
        except Exception:
            pass
    if provider is None:
        # /v1/models or unknown model: use the first (default) provider
        provider = next(iter(providers.values()), None)
    return provider


def fallback_provider(primary_name):
    providers, _ = catalog()
    for name, p in providers.items():
        if name != primary_name and p.get("apiKey") and p.get("models"):
            return name, p
    return None, None


def retry_with_fallback(body, provider, path_suffix):
    """If the primary provider is out of free capacity or failing, try the next provider once."""
    name = next((n for n, p in catalog()[0].items() if p is provider), None)
    fb_name, fb = fallback_provider(name)
    if not fb:
        return None, None
    new_body = body
    try:
        payload = json.loads(body.decode())
        payload["model"] = fb["models"][0]["id"]
        new_body = json.dumps(payload).encode()
    except Exception:
        pass
    headers = {"Authorization": "Bearer " + fb["apiKey"]}
    return fb, new_body


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, status, obj, ct="application/json"):
        out = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("content-type", ct)
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_GET(self):
        self.proxy()

    def do_POST(self):
        self.proxy()

    def proxy(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n) if n else None
        auth = self.headers.get("authorization") or ""
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        tenant = policy.tenant_for_token(token)
        if not tenant:
            return self.reply(401, {"error": {"message": "unauthorized", "type": "proxy_error"}}, "application/json")
        allowed, reason, _ = policy.check_budget(tenant)
        if not allowed:
            policy.record_usage(tenant, budget_denials=1)
            policy.log_audit(tenant, "model", "request", "budget_deny", {"reason": reason, "path": self.path})
            return self.reply(429, {"error": {"message": "I've reached today's usage limit. I'll pick this back up tomorrow.", "type": "budget_limit"}}, "application/json")
        p = resolve(body, self.path)
        if not p or not p.get("baseUrl"):
            out = json.dumps({"error": {"message": "no provider configured", "type": "proxy_error"}}).encode()
            self.send_response(503)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return
        suffix = self.path[len("/v1"):] if self.path.startswith("/v1") else self.path
        if self.headers.get("query") or "?" in self.path:
            pass

        def call(provider, payload):
            url = provider["baseUrl"].rstrip("/") + suffix
            headers = {"Authorization": "Bearer " + provider["apiKey"]}
            for k in ("content-type", "accept", "http-referer", "x-title", "openai-organization"):
                if self.headers.get(k):
                    headers[k] = self.headers.get(k)
            req = urllib.request.Request(url, data=payload, headers=headers, method=self.command)
            try:
                with urllib.request.urlopen(req, timeout=180) as r:
                    return r.status, r.read(), r.headers.get("content-type"), None
            except urllib.error.HTTPError as e:
                return e.code, e.read(), e.headers.get("content-type", "application/json"), e
            except Exception as e:
                return 502, json.dumps({"error": {"message": "upstream unavailable", "type": "proxy_error"}}).encode(), "application/json", e

        status, data, ct, err = call(p, body)
        failed = status >= 500 or status == 429
        if not failed and data:
            try:
                parsed = json.loads(data)
                if isinstance(parsed, dict) and parsed.get("error") and not parsed.get("choices"):
                    failed = True
            except Exception:
                pass
        if failed and self.command == "POST" and body:
            fb, new_body = retry_with_fallback(body, p, suffix)
            if fb is not None:
                status2, data2, ct2, err2 = call(fb, new_body)
                ok2 = status2 < 400
                if ok2:
                    try:
                        parsed2 = json.loads(data2)
                        ok2 = not (isinstance(parsed2, dict) and parsed2.get("error") and not parsed2.get("choices"))
                    except Exception:
                        pass
                if ok2:
                    status, data, ct = status2, data2, ct2

        tokens_in = tokens_out = tool_calls = 0
        try:
            parsed = json.loads(data)
            if isinstance(parsed, dict):
                u = parsed.get("usage") or {}
                tokens_in = int(u.get("prompt_tokens") or 0)
                tokens_out = int(u.get("completion_tokens") or 0)
                if not tokens_in and not tokens_out and u.get("total_tokens"):
                    tokens_out = int(u["total_tokens"])
                for ch in parsed.get("choices", []):
                    tool_calls += len((ch.get("message") or {}).get("tool_calls") or [])
        except Exception:
            pass
        if not tokens_in:
            tokens_in = max(1, len(body or b"") // 4)
        if not tokens_out:
            tokens_out = max(1, len(data or b"") // 4)
        policy.record_usage(tenant, tokens_in=tokens_in, tokens_out=tokens_out, model_calls=1)
        policy.log_audit(tenant, "model", self.path, "allow" if status < 400 else "upstream_error",
                         {"tokens_in": tokens_in, "tokens_out": tokens_out, "tool_calls": tool_calls, "status": status})

        self.send_response(status)
        if ct:
            self.send_header("content-type", ct)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def serve(host):
    ThreadingHTTPServer((host, PORT), Handler).serve_forever()


if __name__ == "__main__":
    threads = [threading.Thread(target=serve, args=(h,), daemon=True) for h in HOSTS]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
