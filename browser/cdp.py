#!/usr/bin/env python3
"""Tiny Chrome DevTools Protocol driver for Bulb's on-demand browser."""
import base64
import json
import os
import sys
import time
import urllib.request
from websockets.sync.client import connect

CDP = "http://127.0.0.1:9229"
SHOTS = "/opt/bulb-browser/shots"


def targets():
    with urllib.request.urlopen(CDP + "/json", timeout=5) as r:
        return json.load(r)


def page_target():
    pages = [t for t in targets() if t.get("type") == "page"]
    if not pages:
        raise RuntimeError("no browser page target")
    return pages[0]


class Client:
    def __init__(self, ws_url):
        self.ws = connect(ws_url, open_timeout=10, max_size=40 * 1024 * 1024)
        self.n = 0

    def call(self, method, params=None, timeout=25):
        self.n += 1
        mid = self.n
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = json.loads(self.ws.recv(timeout=max(0.1, deadline - time.time())))
            except TimeoutError:
                break
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})
        raise TimeoutError(method)

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass


def cmd_open(url):
    t = page_target()
    c = Client(t["webSocketDebuggerUrl"])
    try:
        c.call("Page.enable")
        c.call("Page.navigate", {"url": url})
        deadline = time.time() + 25
        while time.time() < deadline:
            r = c.call("Runtime.evaluate", {"expression": "document.readyState", "returnByValue": True})
            if r.get("result", {}).get("value") == "complete":
                break
            time.sleep(0.3)
        time.sleep(0.5)
        r = c.call("Runtime.evaluate", {
            "expression": "JSON.stringify({url:location.href,title:document.title,text:(document.body.innerText||'').slice(0,1200)})",
            "returnByValue": True,
        })
        print(r.get("result", {}).get("value", "{}"))
    finally:
        c.close()


def cmd_shot(name="screen"):
    os.makedirs(SHOTS, exist_ok=True)
    name = "".join(ch for ch in name if ch.isalnum() or ch in "-_")[:60] or "screen"
    c = Client(page_target()["webSocketDebuggerUrl"])
    try:
        r = c.call("Page.captureScreenshot", {"format": "png"})
        path = os.path.join(SHOTS, name + ".png")
        with open(path, "wb") as f:
            f.write(base64.b64decode(r["data"]))
        print(path)
    finally:
        c.close()


def cmd_eval(expr):
    c = Client(page_target()["webSocketDebuggerUrl"])
    try:
        r = c.call("Runtime.evaluate", {
            "expression": expr,
            "returnByValue": True,
            "awaitPromise": True,
            "userGesture": True,
        })
        if "exceptionDetails" in r:
            print(json.dumps(r["exceptionDetails"], ensure_ascii=False)[:2000])
            return 1
        v = r.get("result", {}).get("value")
        print(json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else v)
    finally:
        c.close()
    return 0


def main():
    if len(sys.argv) < 2:
        print("usage: cdp.py open <url> | shot [name] | eval <js> | tabs")
        return 2
    cmd = sys.argv[1]
    if cmd == "open" and len(sys.argv) >= 3:
        cmd_open(sys.argv[2])
    elif cmd == "shot":
        cmd_shot(sys.argv[2] if len(sys.argv) >= 3 else "screen")
    elif cmd == "eval" and len(sys.argv) >= 3:
        return cmd_eval(sys.argv[2])
    elif cmd == "tabs":
        for t in targets():
            if t.get("type") == "page":
                print(t.get("url"), "|", t.get("title"))
    else:
        print("unknown command")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
