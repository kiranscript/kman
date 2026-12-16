#!/usr/bin/env python3
"""Live security probes for kman v0.4.0 against a throwaway install.

Exercises browser-native Argon2id auth, one-time setup/reset tokens, persistent
sessions, step-up enforcement, /ui/api/* vs /admin/v1/* vs /metrics isolation,
Host/Origin/CSRF defenses, Clear-Site-Data hygiene, kman reset-password, and
online restore validation against a real compiled `kman` binary.

Usage:
    python3 scripts/review-v0.4.0/auth_and_boundary_probes.py [path-to-kman]
"""

from __future__ import annotations

import concurrent.futures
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
import urllib.parse

PASSWORD = "correct-horse-battery-2026"
PASSWORD2 = "staple-correct-horse-2027"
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
) -> tuple[int, dict[str, str], list[str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    hdrs = dict(headers or {})
    if isinstance(body, str):
        body = body.encode("utf-8")
    conn.request(method, path, body=body, headers=hdrs)
    resp = conn.getresponse()
    data = resp.read()
    set_cookies = resp.headers.get_all("Set-Cookie") or []
    hdr_map = {k.lower(): v for k, v in resp.getheaders()}
    conn.close()
    return resp.status, hdr_map, set_cookies, data


def extract_cookie(set_cookies: list[str], name: str) -> str:
    for sc in set_cookies:
        m = re.match(rf"^{re.escape(name)}=([^;]+)", sc)
        if m:
            return m.group(1)
    return ""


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


def main() -> int:
    kman_bin = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("KMAN", "./kman")
    if not os.path.isfile(kman_bin):
        print(f"kman binary not found at {kman_bin}", file=sys.stderr)
        return 2

    tmp = tempfile.mkdtemp(prefix="kman-review-v040-")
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

        mk_file = os.path.join(cfg_dir, "master.key")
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
        print(f"Started kman on admin port {admin_port}, proxy port {proxy_port}")

        same_hdrs = {
            "Host": dash_host,
            "Origin": dash_origin,
            "Sec-Fetch-Site": "same-origin",
            "Content-Type": "application/json",
        }

        # 1. Security headers on /ui/ and /ui/api/auth/status
        st, hdrs, _, _ = raw_request(admin_port, "GET", "/ui/", {"Host": dash_host})
        check("SPA serves 200 on canonical host", st == 200, f"got {st}")
        csp = hdrs.get("content-security-policy", "")
        check(
            "SPA strict CSP",
            "default-src 'none'" in csp
            and "script-src 'self'" in csp
            and "style-src 'self'" in csp
            and "frame-ancestors 'none'" in csp
            and "unsafe-inline" not in csp
            and "unsafe-eval" not in csp,
            f"csp={csp!r}",
        )
        check("SPA X-Frame-Options DENY", hdrs.get("x-frame-options") == "DENY", f"got {hdrs.get('x-frame-options')!r}")
        check("SPA COOP same-origin", hdrs.get("cross-origin-opener-policy") == "same-origin")
        check("SPA CORP same-origin", hdrs.get("cross-origin-resource-policy") == "same-origin")
        check("SPA COEP require-corp", hdrs.get("cross-origin-embedder-policy") == "require-corp")
        check("SPA Cache-Control no-store", hdrs.get("cache-control") == "no-store")

        # 2. Foreign Host (DNS rebinding) & alternate loopback Host
        for bad_host in ["evil.example:8081", f"evil.localhost:{admin_port}", f"kman.localhost:{admin_port + 1}"]:
            st, _, sc, _ = raw_request(admin_port, "GET", "/ui/api/auth/status", {"Host": bad_host})
            check(f"UI API refuses Host {bad_host} with 421", st == 421 and not sc, f"got {st} sc={sc}")

        st, _, sc, body = raw_request(admin_port, "GET", "/ui/", {"Host": f"localhost:{admin_port}"})
        check(
            "SPA alternate loopback host serves cookie-free notice",
            st == 200 and not sc and b"dashboard origin" in body,
            f"st={st} sc={sc}",
        )
        st, _, _, _ = raw_request(admin_port, "POST", "/ui/", {"Host": f"localhost:{admin_port}"})
        check("SPA alternate loopback POST gets 405", st == 405, f"got {st}")

        # 3. Setup token: 5 GETs do not consume; 20 racing POSTs give 1x200 and 19x401
        for i in range(5):
            st, _, _, _ = raw_request(admin_port, "GET", f"/ui/api/auth/setup/{setup_token}", {"Host": dash_host})
            if st != 200:
                check("5 GETs of setup token do not consume", False, f"GET #{i+1} got {st}")
                break
        else:
            check("5 GETs of setup token do not consume", True)

        # Failed setup with bad token must not emit Clear-Site-Data
        st, hdrs, _, _ = raw_request(
            admin_port,
            "POST",
            "/ui/api/auth/setup/not-a-valid-token",
            same_hdrs,
            json.dumps({"password": PASSWORD}),
        )
        check(
            "failed same-origin setup does not emit Clear-Site-Data",
            st == 401 and "clear-site-data" not in hdrs,
            f"st={st} csd={hdrs.get('clear-site-data')!r}",
        )

        # Racing 20 POSTs with fixation cookie
        def post_setup(_: int) -> tuple[int, list[str], dict[str, str]]:
            h = dict(same_hdrs)
            h["Cookie"] = f"{cookie_name}=attacker-fixated-cookie-value-000000000000"
            s, hd, sc, _ = raw_request(
                admin_port,
                "POST",
                f"/ui/api/auth/setup/{setup_token}",
                h,
                json.dumps({"password": PASSWORD}),
            )
            return s, sc, hd

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
            results = list(ex.map(post_setup, range(20)))
        ok_res = [r for r in results if r[0] == 200]
        fail_res = [r for r in results if r[0] == 401]
        check(
            "20 racing setup POSTs: exactly 1x200 and 19x401",
            len(ok_res) == 1 and len(fail_res) == 19,
            f"200={len(ok_res)} 401={len(fail_res)} others={[r[0] for r in results if r[0] not in (200, 401)]}",
        )
        session_cookie = ""
        if ok_res:
            sc_list = ok_res[0][1]
            session_cookie = extract_cookie(sc_list, cookie_name)
            sc_line = sc_list[0] if sc_list else ""
            check(
                "session cookie attributes (HttpOnly, SameSite=Strict, Path=/, not fixated)",
                bool(session_cookie)
                and session_cookie != "attacker-fixated-cookie-value-000000000000"
                and "HttpOnly" in sc_line
                and "SameSite=Strict" in sc_line
                and "Path=/" in sc_line,
                f"Set-Cookie={sc_line!r}",
            )

        auth_hdrs = dict(same_hdrs)
        auth_hdrs["Cookie"] = f"{cookie_name}={session_cookie}"

        # 4. Ninth cookie ignored
        nine_cookies = "; ".join([f"{cookie_name}=bogus{i:038d}" for i in range(8)] + [f"{cookie_name}={session_cookie}"])
        st, _, _, _ = raw_request(admin_port, "GET", "/ui/api/auth/sessions", {"Host": dash_host, "Cookie": nine_cookies})
        check("9th session cookie is ignored (limit 8)", st == 401, f"got {st}")

        # 5. API boundary isolation: cookie refused on /admin/v1/* and /metrics
        for path in ["/admin/v1/keys", "/admin/v1/upstreams", "/admin/v1/settings", "/metrics"]:
            st, _, _, _ = raw_request(
                admin_port,
                "GET",
                path,
                {"Host": f"127.0.0.1:{admin_port}", "Cookie": f"{cookie_name}={session_cookie}"},
            )
            check(f"dashboard cookie refused on {path}", st == 401, f"got {st}")

        # 6. Step-up enforcement before elevation
        for method, path, body in [
            ("POST", "/ui/api/auth/password", json.dumps({"current_password": PASSWORD, "new_password": PASSWORD2})),
            ("POST", "/ui/api/v1/admin-tokens", json.dumps({"name": "probe-tok"})),
            ("POST", "/ui/api/v1/backup", ""),
            ("POST", "/ui/api/v1/prune", "{}"),
            ("POST", "/ui/api/system/restore", "not-a-db"),
            ("POST", "/ui/api/system/rekey", "{}"),
        ]:
            st, _, _, data = raw_request(admin_port, method, path, auth_hdrs, body)
            check(
                f"step-up required on {method} {path}",
                st == 403 and b"step_up_required" in data,
                f"st={st} body={data[:120]!r}",
            )

        # Elevate session via step-up
        st, _, _, _ = raw_request(
            admin_port,
            "POST",
            "/ui/api/auth/step-up",
            auth_hdrs,
            json.dumps({"password": PASSWORD}),
        )
        check("step-up succeeds with operator password", st == 200, f"got {st}")

        # Create admin token and test that bearer token is refused on /ui/api/*
        st, _, _, data = raw_request(
            admin_port,
            "POST",
            "/ui/api/v1/admin-tokens",
            auth_hdrs,
            json.dumps({"name": "probe-tok"}),
        )
        check("elevated session creates admin token", st in (200, 201), f"st={st} body={data[:120]!r}")
        admin_tok = json.loads(data).get("secret", "") if st in (200, 201) else ""
        for path in ["/ui/api/v1/keys", "/ui/api/auth/sessions", "/ui/api/system/status"]:
            st, _, _, _ = raw_request(
                admin_port,
                "GET",
                path,
                {"Host": dash_host, "Authorization": f"Bearer {admin_tok}"},
            )
            check(f"admin bearer token refused on {path}", st == 401, f"got {st}")

        # 7. Cross-origin / CSRF checks on /ui/api/*
        for label, extra in [
            ("cross-site POST", {"Sec-Fetch-Site": "cross-site", "Origin": "https://evil.example"}),
            ("same-site sibling port", {"Sec-Fetch-Site": "same-site", "Origin": f"http://kman.localhost:{admin_port + 1}"}),
            ("foreign Origin", {"Origin": "http://localhost:3000"}),
        ]:
            h = {"Host": dash_host, "Cookie": f"{cookie_name}={session_cookie}", "Content-Type": "application/json"}
            h.update(extra)
            st, hdrs, _, _ = raw_request(admin_port, "POST", "/ui/api/auth/logout", h, "")
            check(
                f"CSRF refused ({label}) without Clear-Site-Data",
                st == 403 and "clear-site-data" not in hdrs,
                f"st={st} csd={hdrs.get('clear-site-data')!r}",
            )

        # 8. Online restore: garbage upload rejected, session stays intact
        st, _, _, data = raw_request(admin_port, "POST", "/ui/api/system/restore", auth_hdrs, b"not a sqlite file")
        check("restore rejects non-sqlite payload with 400", st == 400, f"st={st} body={data[:120]!r}")
        st, _, _, _ = raw_request(admin_port, "GET", "/ui/api/auth/sessions", auth_hdrs)
        check("failed restore leaves session intact", st == 200, f"got {st}")

        # Download a valid backup (elevated), then test valid restore invalidates session
        st, _, _, backup_bytes = raw_request(admin_port, "POST", "/ui/api/v1/backup", auth_hdrs, "")
        check("elevated session downloads valid backup", st == 200 and backup_bytes.startswith(b"SQLite format 3"), f"st={st} len={len(backup_bytes)}")
        if st == 200 and backup_bytes.startswith(b"SQLite format 3"):
            st, hdrs, _, data = raw_request(
                admin_port,
                "POST",
                "/ui/api/system/restore",
                {
                    "Host": dash_host,
                    "Origin": dash_origin,
                    "Sec-Fetch-Site": "same-origin",
                    "Cookie": f"{cookie_name}={session_cookie}",
                    "Content-Type": "application/octet-stream",
                },
                backup_bytes,
            )
            check(
                "online restore succeeds and emits Clear-Site-Data",
                st == 200 and "clear-site-data" in hdrs,
                f"st={st} csd={hdrs.get('clear-site-data')!r} body={data[:160]!r}",
            )
            st, _, _, _ = raw_request(admin_port, "GET", "/ui/api/auth/sessions", auth_hdrs)
            check("session revoked immediately after online restore", st == 401, f"got {st}")

        # 9. Failed login backoff + Clear-Site-Data check
        for attempt in range(3):
            st, hdrs, _, _ = raw_request(
                admin_port,
                "POST",
                "/ui/api/auth/login",
                same_hdrs,
                json.dumps({"password": "wrong-password-12345"}),
            )
            if attempt == 0:
                check(
                    "failed same-origin login does not emit Clear-Site-Data",
                    st == 401 and "clear-site-data" not in hdrs,
                    f"st={st} csd={hdrs.get('clear-site-data')!r}",
                )
        st, hdrs, _, _ = raw_request(
            admin_port,
            "POST",
            "/ui/api/auth/login",
            same_hdrs,
            json.dumps({"password": PASSWORD}),
        )
        check(
            "4th login after 3 failures is rate-limited (429 + Retry-After)",
            st == 429 and "retry-after" in hdrs,
            f"st={st} retry-after={hdrs.get('retry-after')!r}",
        )
        time.sleep(1.2)
        st, _, sc_list, _ = raw_request(
            admin_port,
            "POST",
            "/ui/api/auth/login",
            same_hdrs,
            json.dumps({"password": PASSWORD}),
        )
        check("login succeeds after backoff window", st == 200, f"got {st}")
        session2 = extract_cookie(sc_list, cookie_name)
        auth2 = dict(same_hdrs)
        auth2["Cookie"] = f"{cookie_name}={session2}"

        # 10. kman reset-password: does it immediately revoke existing sessions?
        env = dict(os.environ)
        env["KMAN_ADMIN_URL"] = f"http://127.0.0.1:{admin_port}"
        rp = subprocess.run(
            [kman_bin, "reset-password", "--config-dir", cfg_dir, "--allow-debug"],
            capture_output=True,
            text=True,
            env=env,
        )
        check("kman reset-password exits 0 while serving", rp.returncode == 0, rp.stderr.strip())
        st, _, _, _ = raw_request(admin_port, "GET", "/ui/api/auth/sessions", auth2)
        check(
            "kman reset-password immediately revokes existing sessions before link is used",
            st == 401,
            f"got {st} (session still alive!)",
        )

        # 11. Slow body probe on /ui/api/auth/login (ReadTimeout is 30s; verify quick refusal or bounded lifetime)
        s = socket.create_connection(("127.0.0.1", admin_port), timeout=5)
        s.sendall(
            f"POST /ui/api/auth/login HTTP/1.1\r\n"
            f"Host: {dash_host}\r\n"
            f"Origin: {dash_origin}\r\n"
            f"Sec-Fetch-Site: same-origin\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: 4000\r\n\r\n"
            f'{{"password":"'.encode("utf-8")
        )
        s.settimeout(35.0)
        t0 = time.time()
        try:
            resp_chunk = s.recv(1024)
            elapsed = time.time() - t0
            check(
                "stalled login body closed by listener ReadTimeout (~30s)",
                elapsed <= 34.0,
                f"elapsed={elapsed:.1f}s chunk={resp_chunk[:60]!r}",
            )
        except socket.timeout:
            check("stalled login body closed by listener ReadTimeout (~30s)", False, "still open after 35s")
        finally:
            s.close()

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
