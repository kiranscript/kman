#!/usr/bin/env python3
"""Live security probes for the kman v0.5.0 Node.js/TypeScript port.

Exercises SEA/Node runtime hardening, raw HTTP/2 lowercase method blocking over
TLS, duplicate Location redirect blocking, arbitrary X-Forwarded-* stripping,
cap-only strict model parsing and endpoint-aware reservations, unread-body
early-refusal socket closing, dashboard/admin stream boundaries & HEAD probes,
malicious SQLite backup rejection (views, virtual tables, triggers, corrupt
config pre-swap validation), and ambient proxy immunity against a compiled
`kman` executable.

Usage:
    python3 scripts/review-v0.5.0/node_port_probes.py [path-to-kman]
"""

from __future__ import annotations

import http.client
import http.server
import json
import os
import re
import shutil
import signal
import socket
import sqlite3
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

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


def raw_request(
    port: int,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: bytes | str | None = None,
    timeout: float = 10.0,
) -> tuple[int, dict[str, str], list[tuple[str, str]], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    hdrs = dict(headers or {})
    if isinstance(body, str):
        body = body.encode("utf-8")
    conn.request(method, path, body=body, headers=hdrs)
    resp = conn.getresponse()
    data = resp.read()
    pairs = resp.getheaders()
    hdr_map = {k.lower(): v for k, v in pairs}
    conn.close()
    return resp.status, hdr_map, pairs, data


def raw_socket_exchange(port: int, payload: bytes, timeout: float = 2.0) -> bytes:
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(payload)
        chunks: list[bytes] = []
        while True:
            try:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)
            except TimeoutError:
                break
        return b"".join(chunks)


def h2_frame(frame_type: int, flags: int, stream_id: int, payload: bytes = b"") -> bytes:
    length = len(payload)
    header = bytes([(length >> 16) & 0xFF, (length >> 8) & 0xFF, length & 0xFF, frame_type, flags])
    return header + struct.pack("!I", stream_id & 0x7FFFFFFF) + payload


def h2_lit_header(name: bytes, value: bytes) -> bytes:
    # Literal Header Field without Indexing - New Name (RFC 7541 §6.2.2), raw ASCII < 128 bytes.
    assert len(name) < 128 and len(value) < 128
    return b"\x00" + bytes([len(name)]) + name + bytes([len(value)]) + value


def h2_probe_method(port: int, method: str, path: str, bearer: str) -> tuple[int, str]:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ctx.set_alpn_protocols(["h2"])
    with socket.create_connection(("127.0.0.1", port), timeout=5.0) as raw:
        with ctx.wrap_socket(raw, server_hostname="localhost") as tls:
            assert tls.selected_alpn_protocol() == "h2", f"ALPN={tls.selected_alpn_protocol()}"
            tls.settimeout(5.0)
            block = b"".join([
                h2_lit_header(b":method", method.encode("ascii")),
                h2_lit_header(b":scheme", b"https"),
                h2_lit_header(b":path", path.encode("ascii")),
                h2_lit_header(b":authority", f"127.0.0.1:{port}".encode("ascii")),
                h2_lit_header(b"authorization", f"Bearer {bearer}".encode("ascii")),
            ])
            # Client preface + empty SETTINGS + HEADERS(END_STREAM|END_HEADERS, stream=1)
            tls.sendall(
                b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
                + h2_frame(4, 0, 0, b"")
                + h2_frame(1, 0x05, 1, block)
            )
            body = b""
            status = 0
            x_kman_error = ""
            buf = b""
            deadline = time.time() + 5.0
            while time.time() < deadline:
                chunk = tls.recv(4096)
                if not chunk:
                    break
                buf += chunk
                while len(buf) >= 9:
                    length = (buf[0] << 16) | (buf[1] << 8) | buf[2]
                    ftype = buf[3]
                    flags = buf[4]
                    sid = struct.unpack("!I", buf[5:9])[0] & 0x7FFFFFFF
                    if len(buf) < 9 + length:
                        break
                    payload = buf[9 : 9 + length]
                    buf = buf[9 + length :]
                    if ftype == 4 and not (flags & 0x01):
                        tls.sendall(h2_frame(4, 0x01, 0, b""))  # SETTINGS ACK
                    elif ftype == 1 and sid == 1:
                        # Check indexed :status or literal headers; error JSON in DATA carries code too.
                        if payload[:1] == b"\x88":
                            status = 200
                        if b"403" in payload:
                            status = 403
                    elif ftype == 0 and sid == 1:
                        body += payload
                        if flags & 0x01:
                            try:
                                parsed = json.loads(body.decode("utf-8"))
                                x_kman_error = parsed.get("error", {}).get("code", "")
                                if status == 0 and x_kman_error == "path_not_allowed":
                                    status = 403
                            except Exception:
                                pass
                            return status, x_kman_error
                    elif ftype == 3 and sid == 1:
                        return status, f"RST_STREAM:{payload.hex()}"
            return status, x_kman_error


def wait_for_log(log_path: str, pattern: str, timeout: float = 15.0) -> re.Match[str]:
    deadline = time.time() + timeout
    rx = re.compile(pattern)
    text = ""
    while time.time() < deadline:
        if os.path.exists(log_path):
            text = open(log_path, "r", encoding="utf-8", errors="replace").read()
            m = rx.search(text)
            if m:
                return m
        time.sleep(0.1)
    raise RuntimeError(f"timed out waiting for {pattern!r} in {log_path}; log was:\n{text}")


def make_self_signed(cert_file: str, key_file: str) -> None:
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", key_file, "-out", cert_file, "-days", "1",
            "-subj", "/CN=localhost",
            "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    os.chmod(key_file, 0o600)


class MockUpstreamState:
    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict[str, str], bytes]] = []
        self.mode: str = "ok"
        self.port: int = 0


def start_mock_upstream(state: MockUpstreamState) -> http.server.ThreadingHTTPServer:
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            return

        def handle_any(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length > 0 else b""
            hdrs = {k.lower(): v for k, v in self.headers.items()}
            state.requests.append((self.command, self.path, hdrs, body))
            if self.path == "/redirect-empty-evil":
                self.wfile.write(
                    b"HTTP/1.1 302 Found\r\n"
                    b"Location: \r\n"
                    b"Location: https://evil.example/steal\r\n"
                    b"Content-Length: 0\r\n\r\n"
                )
                return
            if self.path == "/redirect-two-targets":
                self.wfile.write(
                    b"HTTP/1.1 302 Found\r\n"
                    b"Location: /v1/one\r\n"
                    b"Location: /v1/two\r\n"
                    b"Content-Length: 0\r\n\r\n"
                )
                return
            if self.path == "/redirect-empty-safe":
                self.wfile.write(
                    f"HTTP/1.1 302 Found\r\n"
                    f"Location: \r\n"
                    f"Location: http://127.0.0.1:{state.port}/v1/safe\r\n"
                    f"Content-Length: 0\r\n\r\n".encode("ascii")
                )
                return
            payload = b'{"model":"gpt-4o","usage":{"prompt_tokens":10,"completion_tokens":5}}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_GET = handle_any
        do_POST = handle_any
        do_PUT = handle_any
        do_DELETE = handle_any
        do_HEAD = handle_any
        do_OPTIONS = handle_any
        do_TRACE = handle_any

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    state.port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv


def multipart_file(field: str, filename: str, content: bytes) -> tuple[str, bytes]:
    boundary = "----kmanReviewV050Boundary"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{field}"; filename="{filename}"\r\n'
        f"Content-Type: application/octet-stream\r\n\r\n"
    ).encode("utf-8") + content + f"\r\n--{boundary}--\r\n".encode("utf-8")
    return f"multipart/form-data; boundary={boundary}", body


def main() -> int:
    kman_bin = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("KMAN", "server/build/kman")
    if not os.path.isfile(kman_bin):
        print(f"kman binary not found at {kman_bin}", file=sys.stderr)
        return 2
    kman_bin = os.path.abspath(kman_bin)

    tmp = tempfile.mkdtemp(prefix="kman-review-v050-")
    proc: subprocess.Popen[bytes] | None = None
    tls_proc: subprocess.Popen[bytes] | None = None
    mock_srv: http.server.ThreadingHTTPServer | None = None
    trap_sock: socket.socket | None = None

    try:
        print("=== 1. SEA & Node runtime boundary ===")
        cov_dir = os.path.join(tmp, "v8-cov")
        cache_dir = os.path.join(tmp, "compile-cache")
        bad_openssl = os.path.join(tmp, "bad-openssl.cnf")
        with open(bad_openssl, "w", encoding="utf-8") as f:
            f.write("openssl_conf = nonexistent_section\n")
        env_hostile = dict(os.environ)
        env_hostile.update({
            "NODE_OPTIONS": "--inspect=127.0.0.1:0 --require=/nonexistent/evil.js",
            "NODE_DEBUG": "http,fs,net",
            "NODE_COMPILE_CACHE": cache_dir,
            "NODE_V8_COVERAGE": cov_dir,
            "OPENSSL_CONF": bad_openssl,
        })
        r = subprocess.run([kman_bin, "version"], env=env_hostile, capture_output=True, text=True, timeout=15)
        check("NODE_OPTIONS & OPENSSL_CONF ignored on version", r.returncode == 0 and "Debugger listening" not in r.stderr, f"rc={r.returncode} stderr={r.stderr!r}")
        check("NODE_DEBUG/COMPILE_CACHE/V8_COVERAGE stripped", not os.path.exists(cov_dir) and not os.path.exists(cache_dir) and "HTTP " not in r.stderr, f"cov={os.path.exists(cov_dir)} cache={os.path.exists(cache_dir)}")

        r_bad = subprocess.run([kman_bin, "--node-options=--inspect", "version"], capture_output=True, text=True, timeout=15)
        check("disallowed --node-options=--inspect refused", r_bad.returncode != 0, f"rc={r_bad.returncode} out={r_bad.stdout!r} err={r_bad.stderr!r}")

        # Ambient proxy trap socket
        trap_hits: list[str] = []
        trap_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        trap_sock.bind(("127.0.0.1", 0))
        trap_sock.listen(16)
        trap_port = trap_sock.getsockname()[1]

        def accept_trap() -> None:
            while True:
                try:
                    c, addr = trap_sock.accept()
                    trap_hits.append(str(addr))
                    c.close()
                except OSError:
                    break

        threading.Thread(target=accept_trap, daemon=True).start()

        # Start mock upstream
        mock_state = MockUpstreamState()
        mock_srv = start_mock_upstream(mock_state)

        # Configure and start safe-mode kman serve (plain HTTP proxy + admin)
        cfg_dir = os.path.join(tmp, "config")
        data_dir = os.path.join(tmp, "data")
        os.makedirs(cfg_dir, mode=0o700)
        os.makedirs(data_dir, mode=0o700)
        proxy_port = free_port()
        admin_port = free_port()
        dash_host = f"kman.localhost:{admin_port}"
        dash_origin = f"http://{dash_host}"
        cookie_name = f"kman_session_{admin_port}"

        mk_file = os.path.join(cfg_dir, "master.key")
        r_mk = subprocess.run([kman_bin, "keygen"], capture_output=True, check=True)
        with open(mk_file, "wb") as f:
            f.write(r_mk.stdout)
        os.chmod(mk_file, 0o600)

        env_serve = dict(os.environ)
        env_serve.update({
            "HOME": tmp,
            "XDG_CONFIG_HOME": cfg_dir,
            "XDG_DATA_HOME": data_dir,
            "KMAN_MASTER_KEY_FILE": mk_file,
            "KMAN_PROXY_LISTEN": f"127.0.0.1:{proxy_port}",
            "KMAN_ADMIN_LISTEN": f"127.0.0.1:{admin_port}",
            "HTTP_PROXY": f"http://127.0.0.1:{trap_port}",
            "HTTPS_PROXY": f"http://127.0.0.1:{trap_port}",
            "ALL_PROXY": f"http://127.0.0.1:{trap_port}",
            "NODE_USE_ENV_PROXY": "1",
        })
        log_path = os.path.join(tmp, "serve.log")
        log_fp = open(log_path, "wb")
        proc = subprocess.Popen(
            [kman_bin, "--node-options=--jitless", "serve", "--config-dir", cfg_dir],
            env=env_serve,
            stdout=log_fp,
            stderr=subprocess.STDOUT,
        )
        m_setup = wait_for_log(log_path, r'url=(http://kman\.localhost:\d+/ui/setup/[^\s"]+)')
        setup_url = m_setup.group(1)
        setup_token = urllib.parse.urlparse(setup_url).path.rsplit("/", 1)[-1]
        check("safe mode (--node-options=--jitless) boots cleanly", proc.poll() is None)

        # Check SIGUSR1 immunity & Linux process hardening
        if sys.platform.startswith("linux"):
            os.kill(proc.pid, signal.SIGUSR1)
            time.sleep(0.3)
            log_text = open(log_path, "r", encoding="utf-8", errors="replace").read()
            check("SIGUSR1 does not open inspector or crash kman", proc.poll() is None and "Debugger listening" not in log_text, f"poll={proc.poll()}")
            limits = open(f"/proc/{proc.pid}/limits", "r", encoding="utf-8").read()
            m_core = re.search(r"Max core file size\s+(\S+)", limits)
            check("Linux RLIMIT_CORE=0 enforced (safe mode kman-harden.node)", m_core is not None and m_core.group(1) == "0", f"core={m_core.group(1) if m_core else 'missing'}")
            try:
                open(f"/proc/{proc.pid}/mem", "rb").close()
                mem_blocked = False
            except PermissionError:
                mem_blocked = True
            check("Linux PR_SET_DUMPABLE=0 blocks /proc/<pid>/mem", mem_blocked)

        # Complete setup, step up, mint admin token, add openai upstream pointing at mock
        same = {"Host": dash_host, "Origin": dash_origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json"}
        st, hdrs, pairs, data = raw_request(admin_port, "POST", f"/ui/api/auth/setup/{setup_token}", same, json.dumps({"password": PASSWORD}))
        assert st == 200, (st, data)
        cookie_val = next(v.split(";", 1)[0].split("=", 1)[1] for k, v in pairs if k.lower() == "set-cookie" and v.startswith(f"{cookie_name}="))
        authed = {**same, "Cookie": f"{cookie_name}={cookie_val}"}

        st, _, _, data = raw_request(admin_port, "POST", "/ui/api/auth/step-up", authed, json.dumps({"password": PASSWORD}))
        assert st == 200, (st, data)
        st, _, _, data = raw_request(admin_port, "POST", "/ui/api/v1/admin-tokens", authed, json.dumps({"name": "probe"}))
        assert st == 201, (st, data)
        admin_tok = json.loads(data)["secret"]
        adm_hdr = {"Authorization": f"Bearer {admin_tok}", "Content-Type": "application/json"}

        st, _, _, data = raw_request(
            admin_port,
            "POST",
            "/admin/v1/upstreams",
            adm_hdr,
            json.dumps({
                "name": "mock-openai",
                "profile": "openai",
                "host": "127.0.0.1",
                "port": mock_state.port,
                "tls": False,
                "path_allowlist": ["* /**"],
                "auth": {"style": "header", "header": "Authorization: Bearer {key}"},
                "credential": {"name": "main", "secret": "sk-real-upstream-secret-0123456789"},
            }),
        )
        assert st == 201, (st, data)

        st, _, _, data = raw_request(admin_port, "POST", "/admin/v1/keys", adm_hdr, json.dumps({"name": "open-key", "upstream": "mock-openai"}))
        assert st == 201, (st, data)
        open_key = json.loads(data)["secret"]

        # Cap-only key (no allowed_models)
        st, _, _, data = raw_request(
            admin_port,
            "POST",
            "/admin/v1/keys",
            adm_hdr,
            json.dumps({"name": "capped-key", "upstream": "mock-openai", "policy": {"daily_cap_micro": 5000}}),
        )
        assert st == 201, (st, data)
        capped_key = json.loads(data)["secret"]

        # Set a predictable price override for gpt-4o: $1/M in, $2/M out, max_output=10000 -> reservation >= 20000 micro
        st, _, _, data = raw_request(
            admin_port,
            "PUT",
            "/admin/v1/price-overrides",
            adm_hdr,
            json.dumps({"model": "gpt-4o", "input_micro": 1_000_000, "output_micro": 2_000_000, "max_output": 10_000}),
        )
        assert st == 200, (st, data)

        print("\n=== 2. Redirect blocking, X-Forwarded-* stripping & ambient proxy immunity ===")
        mock_state.requests.clear()
        st, hdrs, _, data = raw_request(
            proxy_port,
            "GET",
            "/v1/ok",
            {"Authorization": f"Bearer {open_key}", "X-Forwarded-Prefix": "/internal", "X-Forwarded-Ssl": "on", "X-Keep": "yes"},
        )
        check("proxy forwards directly ignoring HTTP_PROXY/NODE_USE_ENV_PROXY", st == 200 and len(trap_hits) == 0, f"st={st} trap={trap_hits}")
        seen_hdrs = mock_state.requests[-1][2]
        check(
            "arbitrary X-Forwarded-* headers stripped outbound",
            "x-forwarded-prefix" not in seen_hdrs and "x-forwarded-ssl" not in seen_hdrs and seen_hdrs.get("x-keep") == "yes",
            f"seen={seen_hdrs}",
        )

        st, hdrs, _, _ = raw_request(proxy_port, "GET", "/redirect-empty-evil", {"Authorization": f"Bearer {open_key}"})
        check("empty-first + off-host Location 3xx blocked with 502", st == 502 and hdrs.get("x-kman-error") == "upstream_unavailable" and "location" not in hdrs, f"st={st} hdrs={hdrs}")

        st, hdrs, _, _ = raw_request(proxy_port, "GET", "/redirect-two-targets", {"Authorization": f"Bearer {open_key}"})
        check("conflicting multi-Location 3xx blocked with 502", st == 502 and hdrs.get("x-kman-error") == "upstream_unavailable" and "location" not in hdrs, f"st={st} hdrs={hdrs}")

        st, hdrs, pairs, _ = raw_request(proxy_port, "GET", "/redirect-empty-safe", {"Authorization": f"Bearer {open_key}"})
        loc_pairs = [v for k, v in pairs if k.lower() == "location"]
        check("empty-first + same-host Location collapses to single path", st == 302 and loc_pairs == ["/v1/safe"], f"st={st} locs={loc_pairs}")

        print("\n=== 3. Cap-only strict model parsing & endpoint-aware reservations ===")
        mock_state.requests.clear()
        for label, sneaky in [
            ("duplicate model", '{"model":"gpt-4o","model":"gpt-5"}'),
            ("re-cased Model", '{"model":"gpt-4o","Model":"gpt-5"}'),
            ("trailing JSON garbage", '{"model":"gpt-4o"} trailing'),
        ]:
            st, hdrs, _, _ = raw_request(
                proxy_port, "POST", "/v1/chat/completions", {"Authorization": f"Bearer {capped_key}", "Content-Type": "application/json"}, sneaky
            )
            check(f"cap-only key refuses {label}", st == 403 and hdrs.get("x-kman-error") == "unmetered_request", f"st={st} err={hdrs.get('x-kman-error')}")

        # With daily_cap_micro=5000 and max_output=10000 ($0.02 = 20000 micro), max_output_tokens: 1 on /chat/completions must be ignored -> 403 spend_cap_reached
        st, hdrs, _, _ = raw_request(
            proxy_port,
            "POST",
            "/v1/chat/completions",
            {"Authorization": f"Bearer {capped_key}", "Content-Type": "application/json"},
            '{"model":"gpt-4o","max_output_tokens":1}',
        )
        check("cross-endpoint max_output_tokens cannot shrink /chat/completions reservation", st == 403 and hdrs.get("x-kman-error") == "spend_cap_reached", f"st={st} err={hdrs.get('x-kman-error')}")
        check("zero upstream requests leaked on cap-only refusals", len(mock_state.requests) == 0, f"got={len(mock_state.requests)}")

        print("\n=== 4. Unread-body early-refusal socket close ===")
        for label, port, req_bytes, want_status in [
            ("unauth POST /admin/v1/keys", admin_port, b"POST /admin/v1/keys HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100000\r\n\r\nhello", b"HTTP/1.1 401 "),
            ("wrong-Host POST /ui/api/auth/login", admin_port, b"POST /ui/api/auth/login HTTP/1.1\r\nHost: evil.example\r\nContent-Length: 100000\r\n\r\nhello", b"HTTP/1.1 421 "),
            ("POST /kman/healthz", proxy_port, b"POST /kman/healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100000\r\n\r\nhello", b"HTTP/1.1 405 "),
            ("POST /kman/readyz", proxy_port, b"POST /kman/readyz HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100000\r\n\r\nhello", b"HTTP/1.1 405 "),
        ]:
            t0 = time.monotonic()
            resp_bytes = raw_socket_exchange(port, req_bytes, timeout=2.0)
            dt = time.monotonic() - t0
            ok = resp_bytes.startswith(want_status) and b"connection: close" in resp_bytes.lower() and dt < 1.5
            check(f"{label} closes promptly with Connection: close", ok, f"dt={dt:.2f}s head={resp_bytes[:120]!r}")

        print("\n=== 5. Stream & dashboard boundaries ===")
        st, _, _, _ = raw_request(admin_port, "GET", "/ui/api/v1/events/stream", authed)
        check("GET /ui/api/v1/events/stream returns 404 on dashboard mount", st == 404, f"st={st}")

        head_ui_ok = True
        for _ in range(10):
            st, hdrs, _, _ = raw_request(admin_port, "HEAD", "/ui/api/stream", authed)
            if st != 200 or hdrs.get("content-type") != "text/event-stream":
                head_ui_ok = False
                break
        check("10x HEAD /ui/api/stream finish 200 without leaking session slots", head_ui_ok)

        head_adm_ok = True
        for _ in range(20):
            st, hdrs, _, _ = raw_request(admin_port, "HEAD", "/admin/v1/events/stream", {"Authorization": f"Bearer {admin_tok}"})
            if st != 200 or hdrs.get("content-type") != "text/event-stream":
                head_adm_ok = False
                break
        check("20x HEAD /admin/v1/events/stream finish 200 without leaking global slots", head_adm_ok)

        print("\n=== 6. Malicious SQLite backup rejection & pre-swap dry-run ===")
        st, _, _, backup_bytes = raw_request(admin_port, "POST", "/admin/v1/backup", {"Authorization": f"Bearer {admin_tok}"})
        assert st == 200 and backup_bytes.startswith(b"SQLite format 3\x00"), (st, backup_bytes[:32])

        def mutate_backup(sql: str) -> bytes:
            p = os.path.join(tmp, f"mut-{free_port()}.db")
            with open(p, "wb") as f:
                f.write(backup_bytes)
            con = sqlite3.connect(p)
            con.executescript(sql)
            con.commit()
            con.close()
            return open(p, "rb").read()

        for label, sql in [
            ("injected VIEW", "CREATE VIEW evil_view AS SELECT 1;"),
            ("FTS5 VIRTUAL TABLE", "CREATE VIRTUAL TABLE evil_vtab USING fts5(x);"),
            ("injected TRIGGER", "CREATE TRIGGER evil_trig AFTER INSERT ON settings BEGIN SELECT 1; END;"),
            ("tampered audit_log trigger", "DROP TRIGGER audit_log_no_update; CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT 1; END;"),
            ("corrupt settings JSON (pre-swap dry-run)", "INSERT OR REPLACE INTO settings (key, value_json, updated_at, generation) VALUES ('trusted_proxies', '{not json', 1, 1);"),
        ]:
            ct, mp_body = multipart_file("file", "evil.db", mutate_backup(sql))
            st, _, _, data = raw_request(admin_port, "POST", "/ui/api/system/restore", {**authed, "Content-Type": ct}, mp_body)
            st_sess, _, _, _ = raw_request(admin_port, "GET", "/ui/api/auth/sessions", authed)
            check(f"restore refuses {label} leaving live session intact", st == 400 and st_sess == 200, f"restore={st} sess={st_sess} body={data!r}")

        print("\n=== 7. HTTP/2 over TLS lowercase & unsafe :method blocking ===")
        tls_cfg = os.path.join(tmp, "tls-config")
        tls_data = os.path.join(tmp, "tls-data")
        os.makedirs(tls_cfg, mode=0o700)
        os.makedirs(tls_data, mode=0o700)
        cert_file = os.path.join(tmp, "proxy.crt")
        key_file = os.path.join(tmp, "proxy.key")
        make_self_signed(cert_file, key_file)
        tls_proxy_port = free_port()
        tls_admin_port = free_port()
        # Seed tls_data/kman.db from the live backup taken under mk_file (which already holds mock-openai with * /**).
        tls_db = os.path.join(tls_data, "kman.db")
        with open(tls_db, "wb") as f:
            f.write(backup_bytes)
        os.chmod(tls_db, 0o600)
        with open(os.path.join(tls_cfg, "kman.yaml"), "w", encoding="utf-8") as f:
            f.write(
                f"data_dir: {tls_data}\n"
                f"key_source: file\n"
                f"master_key_file: {mk_file}\n"
                f"proxy_listen: 127.0.0.1:{tls_proxy_port}\n"
                f"admin_listen: 127.0.0.1:{tls_admin_port}\n"
                f"tls:\n"
                f"  proxy:\n"
                f"    cert_file: {cert_file}\n"
                f"    key_file: {key_file}\n"
            )
        tls_log = os.path.join(tmp, "tls-serve.log")
        tls_fp = open(tls_log, "wb")
        tls_proc = subprocess.Popen(
            [kman_bin, "serve", "--config-dir", tls_cfg],
            env={**os.environ, "HOME": tmp},
            stdout=tls_fp,
            stderr=subprocess.STDOUT,
        )
        wait_for_log(tls_log, r'msg="kman is running"')

        mock_state.requests.clear()
        for bad_method in ("trace", "TRACE", "connect", "get", "post"):
            st_h2, code_h2 = h2_probe_method(tls_proxy_port, bad_method, "/v1/things", open_key)
            check(f"HTTP/2 :method={bad_method!r} refused on * /** upstream", st_h2 == 403 and code_h2 == "path_not_allowed", f"st={st_h2} code={code_h2}")
        check("HTTP/2 blocked methods sent zero requests to upstream", len(mock_state.requests) == 0, f"got={len(mock_state.requests)}")

    finally:
        for p in (proc, tls_proc):
            if p is not None and p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    p.kill()
        if mock_srv is not None:
            mock_srv.shutdown()
            mock_srv.server_close()
        if trap_sock is not None:
            trap_sock.close()
        shutil.rmtree(tmp, ignore_errors=True)

    print(f"\nSummary: {len(PASSES)} passed, {len(FAILS)} failed")
    if FAILS:
        for f in FAILS:
            print(f"  - {f}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
