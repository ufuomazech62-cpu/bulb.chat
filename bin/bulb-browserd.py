#!/usr/bin/env python3
"""Per-tenant on-demand browser supervisor. No tenant gets Docker access."""
import hmac
import json
import os
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = "/srv/bulb-tenants"
REGISTRY = BASE + "/registry.json"
SHARED = "/srv/bulb-chat/browser"
IMAGE = "ghcr.io/elie222/rakazo/computer:latest"
HOSTS = ["127.0.0.1", "172.17.0.1"]
PORT = 18801
IDLE_SEC = 900
MAX_AWAKE_SEC = 3600


def registry():
    try:
        with open(REGISTRY) as f:
            return json.load(f)
    except Exception:
        return {}


def sh(cmd, timeout=60):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)


def tenant_for_token(token):
    for tid, rec in registry().items():
        if hmac.compare_digest(token, rec.get("browser_token", "")):
            return tid, rec
    return None, None


def running(name):
    return sh(f"docker inspect -f '{{{{.State.Running}}}}' {name}").stdout.strip() == "true"


def container_name(tid):
    return "bulb-br-" + tid


def gateway_name(tid):
    return "bulb-tg-" + tid


def activity_file(tid):
    return f"{BASE}/{tid}/browser.activity"


def touch(tid):
    with open(activity_file(tid), "w") as f:
        f.write(str(int(time.time())))


def idle_age(tid):
    try:
        return int(time.time()) - int(open(activity_file(tid)).read().strip())
    except Exception:
        return 999999


def start_browser(tid, rec):
    name = container_name(tid)
    tdir = f"{BASE}/{tid}"
    if not running(name):
        if sh(f"docker inspect {name}").returncode == 0:
            sh(f"docker rm -f {name}")
        cmd = (
            f"docker run -d --name {name} --restart=no --network container:{gateway_name(tid)} "
            f"--user {rec['uid']}:{rec['gid']} --shm-size=512m "
            f"-v {tdir}/browser-home:/home/rakazo "
            f"-v {tdir}/shots:/opt/bulb-browser/shots "
            f"-v {SHARED}/init.sh:/opt/bulb-browser/init.sh:ro "
            f"-v {SHARED}/cdp.py:/opt/bulb-browser/cdp.py:ro "
            f"--entrypoint /opt/bulb-browser/init.sh {IMAGE}"
        )
        r = sh(cmd, timeout=90)
        if r.returncode != 0:
            return False, "start failed: " + r.stderr.strip()[-400:]
    for _ in range(60):
        r = sh(f"docker exec {name} curl -fsS -m 2 http://127.0.0.1:9229/json/version", timeout=10)
        if r.returncode == 0 and "Browser" in r.stdout:
            touch(tid)
            return True, "awake"
        time.sleep(0.5)
    log = sh(f"docker logs --tail 20 {name}").stderr[-400:]
    return False, "browser not ready: " + log


def stop_browser(tid):
    name = container_name(tid)
    if sh(f"docker inspect {name}").returncode == 0:
        sh(f"docker stop -t 5 {name}", timeout=30)
        sh(f"docker rm -f {name}", timeout=30)
    return "sleeping"


def cdp(tid, rec, args):
    ok, msg = start_browser(tid, rec)
    if not ok:
        return False, msg
    touch(tid)
    name = container_name(tid)
    quoted = " ".join("'" + a.replace("'", "'\\''") + "'" for a in args)
    r = sh(f"docker exec {name} python3 /opt/bulb-browser/cdp.py {quoted}", timeout=90)
    out = (r.stdout or r.stderr).strip()
    if args and args[0] == "shot":
        out = out.replace("/opt/bulb-browser/shots/", "/home/bulb/browser-shots/")
    return r.returncode == 0, out


def handle_call(tid, rec, payload):
    cmd = payload.get("cmd", "status")
    args = payload.get("args", [])
    if cmd == "start":
        return start_browser(tid, rec)
    if cmd == "stop":
        return True, stop_browser(tid)
    if cmd == "status":
        if running(container_name(tid)):
            return True, f"awake (idle {idle_age(tid)}s)"
        return True, f"sleeping (idle {idle_age(tid)}s)"
    if cmd in ("open", "shot", "eval", "tabs"):
        return cdp(tid, rec, [cmd] + [str(a) for a in args])
    return False, "unknown command"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        token = self.headers.get("X-Bulb-Token", "")
        tid, rec = tenant_for_token(token)
        if not tid:
            self.send_response(403)
            self.end_headers()
            return
        n = int(self.headers.get("content-length") or 0)
        try:
            payload = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            payload = {}
        try:
            ok, out = handle_call(tid, rec, payload)
        except Exception as e:
            ok, out = False, str(e)[:400]
        data = json.dumps({"ok": ok, "out": out}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def watchdog():
    while True:
        time.sleep(60)
        for tid, rec in registry().items():
            name = container_name(tid)
            if not running(name):
                continue
            age = idle_age(tid)
            up = sh(f"docker inspect -f '{{{{.State.StartedAt}}}}' {name}").stdout.strip()
            try:
                started = time.mktime(time.strptime(up[:19], "%Y-%m-%dT%H:%M:%S"))
                awake = int(time.time() - started)
            except Exception:
                awake = 0
            conn_vnc = sh("ss -tn 2>/dev/null | grep -c 'ESTAB.*127.0.0.1:5909'").stdout.strip()
            conn_cdp = sh(f"docker exec {name} ss -tn 2>/dev/null | grep -c 'ESTAB.*127.0.0.1:9229'").stdout.strip()
            conns = int(conn_vnc or 0) + int(conn_cdp or 0)
            if (age >= IDLE_SEC and conns == 0) or awake >= MAX_AWAKE_SEC:
                stop_browser(tid)


def serve(host):
    ThreadingHTTPServer((host, PORT), Handler).serve_forever()


if __name__ == "__main__":
    threading.Thread(target=watchdog, daemon=True).start()
    threads = [threading.Thread(target=serve, args=(h,), daemon=True) for h in HOSTS]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
