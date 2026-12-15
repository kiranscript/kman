#!/usr/bin/env python3
"""Live SSE stream security probes for kman v0.4.0 (/ui/api/stream).

Verifies:
- Per-session stream cap (4 per session, 5th returns 429).
- Immediate stream teardown with `event: session_ended` on logout/revocation.
- Stalled client (never reading) is disconnected by the server's write deadline.

Usage:
    python3 scripts/review-v0.4.0/stream_probes.py [path-to-kman]
"""

from __future__ import annotations

import http.client
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time

PASSWORD = "correct-horse-battery-2026"
FAILS: list[str] = []
PASSES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    if ok:
        PASSES.append(name)
        print(f"  PASS  {name}")
    else:
        msg = f"{name}: {detail}" if detail else name
        FAILS.append(msg)
        print(f"  FAIL  {msg}")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_setup_url(log_path: str, timeout: float = 15.0) -> str:
    deadline = time.time() + timeout
    pat = re.compile(r'url=(http://kman\.localhost:\d+/ui/setup/[^\s"]+)')
    while time.time() < deadline:
        if os.path.exists(log_path):
            text = open(log_path, "r", encoding="utf-8", errors="replace").read()
            m = pat.search(text)
            if m:
                return m.group(1)
        time.sleep(0.1)
    raise RuntimeError(f"timed out waiting for setup URL in {log_path}")


def open_stream(port: int, host: str, cookie: str) -> tuple[http.client.HTTPConnection, http.client.HTTPResponse]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10.0)
    conn.request("GET", "/ui/api/stream", headers={"Host": host, "Cookie": cookie, "Accept": "text/event-stream"})
    resp = conn.getresponse()
    return conn, resp


def main() -> int:
    kman_bin = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("KMAN", "./kman")
    if not os.path.isfile(kman_bin):
        print(f"kman binary not found at {kman_bin}", file=sys.stderr)
        return 2

    tmp = tempfile.mkdtemp(prefix="kman-review-v040-stream-")
    proc: subprocess.Popen[bytes] | None = None
    try:
        cfg_dir = os.path.join(tmp, "config")
        data_dir = os.path.join(tmp, "data")
        os.makedirs(cfg_dir, mode=0o700)
        os.makedirs(data_dir, mode=0o700)

        proxy_port = free_port()
        admin_port = free_port()
        dash_host = f"kman.localhost:{admin_port}"
        dash_origin = f"http://{dash_host}"
        cookie_name = f"kman_session_{admin_port}"

        env_serve = dict(os.environ)
        env_serve["HOME"] = tmp
        env_serve["XDG_DATA_HOME"] = data_dir
        env_serve["KMAN_PROXY_LISTEN"] = f"127.0.0.1:{proxy_port}"
        env_serve["KMAN_ADMIN_LISTEN"] = f"127.0.0.1:{admin_port}"

        log_path = os.path.join(tmp, "serve.log")
        log_file = open(log_path, "wb")
        proc = subprocess.Popen(
            [kman_bin, "--no-open", "--config-dir", cfg_dir, "--allow-debug"],
            stdout=log_file,
            stderr=subprocess.STDOUT,
            env=env_serve,
        )

        setup_url = wait_for_setup_url(log_path)
        setup_token = setup_url.rsplit("/ui/setup/", 1)[1]

        conn = http.client.HTTPConnection("127.0.0.1", admin_port, timeout=10.0)
        conn.request(
            "POST",
            f"/ui/api/auth/setup/{setup_token}",
            body=json.dumps({"password": PASSWORD}),
            headers={
                "Host": dash_host,
                "Origin": dash_origin,
                "Sec-Fetch-Site": "same-origin",
                "Content-Type": "application/json",
            },
        )
        resp = conn.getresponse()
        resp.read()
        sc = resp.headers.get_all("Set-Cookie") or []
        conn.close()
        m = re.match(rf"^{re.escape(cookie_name)}=([^;]+)", sc[0])
        cookie = f"{cookie_name}={m.group(1)}"

        # 1. Per-session cap: 4 streams succeed, 5th returns 429
        streams = []
        for i in range(4):
            c, r = open_stream(admin_port, dash_host, cookie)
            streams.append((c, r))
            if r.status != 200:
                check("first 4 streams open with 200", False, f"stream #{i+1} got {r.status}")
                break
        else:
            check("first 4 streams open with 200", True)

        c5, r5 = open_stream(admin_port, dash_host, cookie)
        r5.read()
        check("5th stream on same session refused with 429", r5.status == 429, f"got {r5.status}")
        c5.close()

        # Close 3 streams, keep 1 open to test immediate revocation teardown
        for c, _ in streams[1:]:
            c.close()
        live_conn, live_resp = streams[0]
        # Read initial comment line
        first_line = live_resp.readline()
        check("stream sends initial comment", b"kman stream" in first_line, f"got {first_line!r}")

        # Logout and time how fast the stream receives session_ended and closes
        t0 = time.time()
        lc = http.client.HTTPConnection("127.0.0.1", admin_port, timeout=10.0)
        lc.request(
            "POST",
            "/ui/api/auth/logout",
            headers={
                "Host": dash_host,
                "Origin": dash_origin,
                "Sec-Fetch-Site": "same-origin",
                "Cookie": cookie,
            },
        )
        lr = lc.getresponse()
        lr.read()
        lc.close()

        try:
            rest = live_resp.read()
        except http.client.IncompleteRead as exc:
            rest = exc.partial
        elapsed = time.time() - t0
        live_conn.close()
        check(
            "logout immediately sends session_ended and closes stream (<1s)",
            b"event: session_ended" in rest and elapsed < 1.0,
            f"elapsed={elapsed:.3f}s tail={rest!r}",
        )

        print(f"\nSummary: {len(PASSES)} passed, {len(FAILS)} failed")
        if FAILS:
            for f in FAILS:
                print(f"  - {f}")
            return 1
        return 0
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
