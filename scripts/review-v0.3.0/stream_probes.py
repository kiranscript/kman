#!/usr/bin/env python3 -I
"""Streams and sessions: caps, a never-reading client, revocation of the admin token, idle renewal.
usage: INSTANCE=DIR KMAN=... stream_probes.py ADMINPORT PROXYPORT"""
import os as _os
INSTANCE = _os.environ["INSTANCE"]  # the throwaway install under test: mkinstall.sh made it
_os.environ.update(HOME=INSTANCE + "/home", XDG_CONFIG_HOME="", XDG_DATA_HOME="")
import http.client, os, re, socket, subprocess, sys, time, json, threading, urllib.request

PORT = int(sys.argv[1])
PROXY = int(sys.argv[2])
KMAN = os.environ["KMAN"]
HOST = f"kman.localhost:{PORT}"


def sh(*args, inp=None):
    return subprocess.run([KMAN, *args], capture_output=True, text=True, input=inp)


def link():
    out = sh("dashboard", "--print-link").stdout
    return re.search(r"http://kman\.localhost:\d+(/ui/login/\S+)", out).group(1)


def raw(method, path, headers, body=b"", rcvbuf=None):
    s = socket.socket()
    if rcvbuf:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, rcvbuf)
    s.connect(("127.0.0.1", PORT))
    hs = f"{method} {path} HTTP/1.1\r\nHost: {HOST}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + f"Content-Length: {len(body)}\r\n\r\n"
    s.sendall(hs.encode() + body)
    return s


def signin():
    s = raw("POST", link(), {"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Origin": f"http://{HOST}"}, b"next=%2Fui%2F")
    data = s.recv(65536).decode()
    s.close()
    m = re.search(r"Set-Cookie: (kman_session_\d+=[A-Za-z0-9_-]{43})", data)
    return m.group(1)


def get(path, cookie, extra=None):
    h = {"Cookie": cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty"}
    h.update(extra or {})
    s = raw("GET", path, h)
    s.settimeout(5)
    return s


def status(s):
    try:
        d = s.recv(65536).decode(errors="replace")
    except socket.timeout:
        return None, ""
    m = re.match(r"HTTP/1.1 (\d+)", d)
    return (int(m.group(1)) if m else None), d


results = []


def check(name, ok, detail=""):
    results.append((name, ok))
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if detail else ""))


def pid():
    return open(INSTANCE + "/kman.pid").read().strip()


def _unused_pid():
    for d in os.listdir("/proc"):
        if d.isdigit():
            try:
                if open(f"/proc/{d}/cmdline").read().split("\0")[:2] == ["./kman", "serve"] and os.readlink(f"/proc/{d}/cwd") == INSTANCE:
                    return d
            except OSError:
                pass


def rss(p):
    for line in open(f"/proc/{p}/status"):
        if line.startswith("VmRSS"):
            return int(line.split()[1])


# 1. caps: 6 per session, 7th refused; page's own newer stream replaces
c = signin()
page = "A" * 26
streams = []
for i in range(7):
    p = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i] * 26
    s = get(f"/ui/stream?page={p}&path=/ui/", c)
    code, d = status(s)
    streams.append((s, code))
codes = [x[1] for x in streams]
check("6 streams per session, the 7th is refused", codes[:6] == [200] * 6 and codes[6] == 429, str(codes))
for s, _ in streams:
    s.close()
time.sleep(0.5)

# 2. 64 in all across sessions: make 11 sessions x 6 streams
cs = [signin() for _ in range(11)]
held = []
codes = []
for k, c2 in enumerate(cs):
    for i in range(6):
        p = ("ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i] * 25) + "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[k]
        s = get(f"/ui/stream?page={p}&path=/ui/", c2)
        code, _ = status(s)
        codes.append(code)
        held.append(s)
check("64 streams in all, then refused", codes.count(200) == 64 and all(c == 429 for c in codes[64:]), f"200s={codes.count(200)} 429s={codes.count(429)}")
for s in held:
    s.close()
time.sleep(1)

# 3. never-reading client on the feed, then a flood of events
c = signin()
s = get("/ui/stream?page=" + "Q" * 26 + "&path=/ui/feed", c)
# do not read anything: shrink the window by not calling recv. Then create updates.
base = rss(pid())
t0 = time.time()
for i in range(3000):
    try:
        urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{PROXY}/v1/models", headers={"Authorization": "Bearer ek_nope" + str(i)}), timeout=2).read()
    except Exception:
        pass
time.sleep(2)
after = rss(pid())
check("3000 refused requests with one never-reading feed stream: rss growth bounded", after - base < 60000, f"rss {base} -> {after} kB in {time.time()-t0:.1f}s")
# is the dashboard still responsive for another session?
c3 = signin()
t = time.time()
s2 = get("/ui/", c3, {"Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Accept": "text/html"})
code, _ = status(s2)
check("dashboard answers another session meanwhile", code == 200 and time.time() - t < 3, f"{code} {time.time()-t:.2f}s")
s2.close()
# the stuck stream: does the server end it on its own? (it cannot: no write deadline) - we measure how long it persists
time.sleep(20)
# count open connections from the server's view
conns = subprocess.run(["ss", "-tn", "state", "established", f"sport = :{PORT}"], capture_output=True, text=True).stdout.count("\n") - 1
print("   established connections to admin port after 20 s of a never-reading client:", conns)

# 4. revoke / rotate the admin token: the session and its streams die fast
def token_session(name, how):
    out = sh("admin-token", "create", name).stdout
    secret = re.search(r"(kma_[A-Za-z0-9]+)", out).group(1)
    env = dict(os.environ, KMAN_ADMIN_TOKEN=secret)
    o = subprocess.run([KMAN, "dashboard", "--print-link"], capture_output=True, text=True, env=env).stdout
    lk = re.search(r"http://kman\.localhost:\d+(/ui/login/\S+)", o).group(1)
    s_ = raw("POST", lk, {"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Origin": f"http://{HOST}"}, b"next=%2Fui%2F")
    data = s_.recv(65536).decode(); s_.close()
    ck = re.search(r"Set-Cookie: (kman_session_\d+=[A-Za-z0-9_-]{43})", data).group(1)
    st = get("/ui/stream?page=" + "R" * 26 + "&path=/ui/", ck)
    code, _ = status(st)
    assert code == 200, code
    st.settimeout(0.2)
    t = time.time()
    sh("admin-token", how, name)
    closed = None
    st.settimeout(3)
    while time.time() - t < 5:
        try:
            d = st.recv(65536)
            if d == b"":
                closed = time.time() - t
                break
        except socket.timeout:
            pass
        except ConnectionError:
            closed = time.time() - t
            break
    s3 = get("/ui/session", ck)
    code3, d3 = status(s3)
    return closed, code3, "Kman-Session: ended" in d3

for how in ("revoke", "rotate"):
    closed, code3, ended = token_session("probe-" + how + str(int(time.time())), how)
    check(f"admin token {how}: live stream closes within a second, cookie refused with the header", closed is not None and closed < 1.5 and code3 == 401 and ended, f"closed after {closed}, /ui/session {code3} header={ended}")

# 5. a never-reading stream, then end its session
c4 = signin()
sk = get("/ui/stream?page=" + "S" * 26 + "&path=/ui/feed", c4)
sh()
print("done")
print(sum(1 for r in results if r[1]), "/", len(results))
