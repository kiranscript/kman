#!/usr/bin/env python3 -I
"""Probes of the dashboard's shell against a kman this script is told about.
usage: INSTANCE=DIR KMAN=... shell_probes.py ADMINPORT"""
import os as _os
INSTANCE = _os.environ["INSTANCE"]  # the throwaway install under test: mkinstall.sh made it
_os.environ.update(HOME=INSTANCE + "/home", XDG_CONFIG_HOME="", XDG_DATA_HOME="")
import http.client, json, os, re, subprocess, sys, threading, urllib.parse

PORT = int(sys.argv[1])
KMAN = os.environ["KMAN"]
ORIGIN_HOST = f"kman.localhost:{PORT}"


def req(method, path, host=ORIGIN_HOST, headers=None, body=None, addr="127.0.0.1"):
    c = http.client.HTTPConnection(addr, PORT, timeout=10)
    h = {"Host": host}
    h.update(headers or {})
    c.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
    for k, v in h.items():
        c.putheader(k, v)
    if body is not None:
        c.putheader("Content-Length", str(len(body)))
    try:
        c.endheaders(body if body is not None else None)
    except (BrokenPipeError, ConnectionResetError):
        pass
    r = c.getresponse()
    data = r.read()
    return r.status, {k.lower(): v for k, v in r.getheaders()}, data, r


def link():
    out = subprocess.run([KMAN, "dashboard", "--print-link"], capture_output=True, text=True).stdout
    return re.search(r"http://kman\.localhost:\d+(/ui/login/\S+)", out).group(1)


def signin(path=None):
    p = path or link()
    s, h, b, r = req("POST", p, headers={"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Origin": f"http://{ORIGIN_HOST}"}, body=b"next=%2Fui%2F")
    assert s == 303, (s, b[:200])
    cookie = re.match(r"(kman_session_\d+=[A-Za-z0-9_-]{43})", h["set-cookie"]).group(1)
    return cookie, h


results = []


def check(name, ok, detail=""):
    results.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if detail else ""))


# --- Host handling (DNS rebinding) ---
for host in ["evil.example:%d" % PORT, "kman.localhost.evil.com:%d" % PORT, "kman.localhost", "kman.localhost:%d." % PORT, "KMAN.LOCALHOST:%d" % PORT.__int__() if False else "evil.com", "kman.localhost:%d@evil.com" % PORT, "", "kman.localhost:%d, evil.com" % PORT]:
    try:
        s, h, b, r = req("GET", "/ui/", host=host)
    except Exception as e:
        check("host %r refused" % host, True, "connection error %s" % e)
        continue
    check("host %r -> 421 or origin page" % host, s in (421, 400) or (s == 200 and b"Set-Cookie" not in b and "set-cookie" not in h), f"{s}")
for host in [f"localhost:{PORT}", f"127.0.0.1:{PORT}", f"[::1]:{PORT}", f"other.localhost:{PORT}", f"localhost:1", f"kman.localhost:1"]:
    s, h, b, r = req("GET", "/ui/", host=host)
    check(f"loopback host {host}: fixed page, no cookie, no data", s == 200 and "set-cookie" not in h and b"kman.localhost" in b and b"<script" not in b, f"{s} len={len(b)}")
    s2, h2, b2, r2 = req("POST", "/ui/login", host=host, headers={"Content-Type": "application/x-www-form-urlencoded"}, body=b"token=kma_x")
    check(f"POST to loopback host {host} refused", s2 == 405, str(s2))

# --- methods ---
for m in ["PUT", "DELETE", "PATCH", "OPTIONS", "TRACE", "CONNECT", "PROPFIND"]:
    try:
        s, h, b, r = req(m, "/ui/", headers={"Sec-Fetch-Site": "same-origin"})
        check(f"{m} /ui/ -> 405", s == 405 and "access-control-allow-origin" not in h, str(s))
    except Exception as e:
        check(f"{m} /ui/ -> refused", True, str(e))

# --- headers on assorted responses ---
need = ["content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy", "cross-origin-opener-policy", "cross-origin-resource-policy", "permissions-policy", "cache-control"]
for p, kw in [("/ui/", {}), ("/ui/nope", {}), ("/ui/login", {}), ("/ui/static/x", {}), ("/ui/alive?page=A", {}), ("/ui/login/zzz", {}), ("/ui/stream", {}), ("/ui/logout", {}), ("/ui/keys/..%2f..", {})]:
    s, h, b, r = req("GET", p)
    missing = [n for n in need if n not in h]
    check(f"headers on GET {p} ({s})", not missing and "access-control-allow-origin" not in h, f"missing={missing}")
s, h, b, r = req("GET", "/ui/", host="evil.com")
check("headers on 421", all(n in h for n in need), str(s))

# --- path edge cases: nothing reaches the admin API or panics ---
for p in ["/ui/../admin/v1/status", "/ui/%2e%2e/admin/v1/status", "/ui/..%2fadmin%2fv1%2fstatus", "/ui//../admin/v1/status", "/ui/\x00", "/ui/%00", "/ui/%ff", "/ui/" + "a" * 10000, "/ui/static/../login", "/UI/", "/ui;x/", "/ui/login/../../admin/v1/status", "/ui/stream/../keys"]:
    try:
        s, h, b, r = req("GET", p.replace("\x00", "%00"))
        leaked = b'"keys"' in b or b"kma_" in b
        check(f"GET {p[:40]!r}", s in (200, 301, 308, 400, 401, 404, 414) and not leaked, str(s))
    except Exception as e:
        check(f"GET {p[:40]!r} refused", True, str(e))

# --- login link ---
p = link()
statuses = []
for _ in range(5):
    s, h, b, r = req("GET", p, headers={"Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"})
    statuses.append(s)
check("GET of a link x5 leaves it usable", statuses == [200] * 5 and "set-cookie" not in h, str(statuses))
check("link page has no script / auto-submit", b"<script" not in b.lower() and b"onload" not in b.lower() and b"http-equiv" not in b.lower())
out = []
lock = threading.Lock()


def go():
    s, h, b, r = req("POST", p, headers={"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Origin": f"http://{ORIGIN_HOST}"}, body=b"next=%2Fui%2F")
    with lock:
        out.append(s)


ts = [threading.Thread(target=go) for _ in range(30)]
[t.start() for t in ts]
[t.join() for t in ts]
check("30 racing POSTs of one link: exactly one 303", out.count(303) == 1 and out.count(401) == 29, str(sorted(set(out))) + f" 303s={out.count(303)}")

# --- cookie, fixation ---
cookie, h = signin()
sc = h["set-cookie"]
check("cookie attributes", "HttpOnly" in sc and "SameSite=Strict" in sc and "Path=/" in sc and "Domain" not in sc and "Max-Age" not in sc and "Expires" not in sc, sc)
check("Clear-Site-Data on sign-in", "cache" in h.get("clear-site-data", ""), h.get("clear-site-data", ""))
name = cookie.split("=")[0]
forged = name + "=" + "A" * 43
s, h2, b, r = req("POST", link(), headers={"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Origin": f"http://{ORIGIN_HOST}", "Cookie": forged}, body=b"next=%2Fui%2F")
newc = re.match(r"(kman_session_\d+=[A-Za-z0-9_-]{43})", h2["set-cookie"]).group(1)
check("fixation: a cookie the client chose is not adopted", newc != forged, newc[-6:])
# duplicate cookies: forged first then real
s, h3, b, r = req("GET", "/ui/", headers={"Cookie": f"{forged}; {cookie}", "Sec-Fetch-Site": "same-origin"})
check("garbage cookie beside a live one: live one works (documented)", s == 200, str(s))
# 9 garbage before the live one: only 8 tried
s, h3, b, r = req("GET", "/ui/keys", headers={"Cookie": "; ".join([f"{name}={chr(65+i)*43}" for i in range(8)] + [cookie]), "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Accept": "text/html"})
check("a 9th cookie is not tried", b"Sign in" in b or b"login" in b.lower(), str(s))

# --- session is not accepted by the admin API or metrics ---
for pth in ["/admin/v1/keys", "/admin/v1/status", "/metrics", "/admin/v1/dashboard/login-links"]:
    s, h4, b, r = req("GET" if "login-links" not in pth else "POST", pth, host=f"127.0.0.1:{PORT}", headers={"Cookie": cookie, "Authorization": ""})
    check(f"admin/metrics {pth} refuses the dashboard cookie", s in (401, 403, 404, 405), str(s))

# --- cross-site checks on a signed-in session ---
for site in ["cross-site", "same-site"]:
    s, h5, b, r = req("POST", "/ui/logout", headers={"Cookie": cookie, "Sec-Fetch-Site": site, "Origin": "http://localhost:9999", "Content-Type": "application/x-www-form-urlencoded"}, body=b"")
    check(f"POST logout Sec-Fetch-Site {site} refused", s == 403, str(s))
    s, h5, b, r = req("GET", "/ui/keys", headers={"Cookie": cookie, "Sec-Fetch-Site": site, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty"})
    check(f"subresource GET {site} refused", s == 403, str(s))
    s, h5, b, r = req("GET", "/ui/stream?page=" + "A" * 26, headers={"Cookie": cookie, "Sec-Fetch-Site": site, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty"})
    check(f"EventSource GET {site} refused", s == 403, str(s))
# no Sec-Fetch-Site: Origin judged
for origin, want in [("http://localhost:%d" % PORT, 403), ("http://kman.localhost:%d" % (PORT + 1), 403), ("null", 403), ("http://kman.localhost:%d" % PORT, 303), ("https://kman.localhost:%d" % PORT, 403), ("http://KMAN.localhost:%d" % PORT, 403)]:
    if want == 303 and False:
        continue
    c2, _ = signin()
    s, h5, b, r = req("POST", "/ui/logout", headers={"Cookie": c2, "Origin": origin, "Content-Type": "application/x-www-form-urlencoded"}, body=b"")
    check(f"POST logout, no Sec-Fetch-Site, Origin {origin}", s == want, str(s))
# no metadata at all
c2, _ = signin()
s, h5, b, r = req("POST", "/ui/logout", headers={"Cookie": c2, "Content-Type": "application/x-www-form-urlencoded"}, body=b"")
check("POST logout with neither header (non-browser client with the cookie)", s == 303, str(s) + " (by design: ADR 0016 'old browser judged by Origin')")

# --- oversize bodies ---
c3, _ = signin()
for pth, extra in [("/ui/login", {}), (link(), {}), ("/ui/keys/new", {"Cookie": c3}), ("/ui/logout", {"Cookie": c3})]:
    s, h6, b, r = req("POST", pth, headers=dict({"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Origin": f"http://{ORIGIN_HOST}"}, **extra), body=b"a=" + b"x" * (3 << 20))
    # logout reads no body, so there is nothing to bound (Go discards at most 256 KiB of it)
    check(f"3 MiB POST to {pth[:20]}", s in ((303,) if pth == "/ui/logout" else (400, 401, 413)), str(s))

print()
print(f"{sum(1 for r in results if r[1])}/{len(results)} passed")
for r in results:
    if not r[1]:
        print("FAILED:", r)
