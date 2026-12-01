#!/usr/bin/env python3 -I
"""A stream whose client never reads: does it end with its session? usage: INSTANCE=DIR KMAN=... slow_stream_probe.py ADMINPORT PROXYPORT"""
import os as _os
INSTANCE = _os.environ["INSTANCE"]  # the throwaway install under test: mkinstall.sh made it
_os.environ.update(HOME=INSTANCE + "/home", XDG_CONFIG_HOME="", XDG_DATA_HOME="")
import os, re, socket, subprocess, sys, time, urllib.request
PORT, PROXY = int(sys.argv[1]), int(sys.argv[2]); KMAN = os.environ["KMAN"]; HOST = f"kman.localhost:{PORT}"
sh = lambda *a, env=None: subprocess.run([KMAN, *a], capture_output=True, text=True, env=env)
name = "slow" + str(int(time.time()))
secret = re.search(r"(kma_[A-Za-z0-9]+)", sh("admin-token", "create", name).stdout).group(1)
env = dict(os.environ, KMAN_ADMIN_TOKEN=secret)
lk = re.search(r"(/ui/login/\S+)", subprocess.run([KMAN, "dashboard", "--print-link"], capture_output=True, text=True, env=env).stdout).group(1)
def raw(method, path, headers, body=b"", rcvbuf=None):
    s = socket.socket()
    if rcvbuf: s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, rcvbuf)
    s.connect(("127.0.0.1", PORT))
    s.sendall((f"{method} {path} HTTP/1.1\r\nHost: {HOST}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + f"Content-Length: {len(body)}\r\n\r\n").encode() + body)
    return s
s = raw("POST", lk, {"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Origin": f"http://{HOST}"}, b"next=%2Fui%2F")
ck = re.search(r"Set-Cookie: (kman_session_\d+=[A-Za-z0-9_-]{43})", s.recv(65536).decode()).group(1); s.close()
conns = lambda: subprocess.run(["ss", "-tn", "state", "established", f"sport = :{PORT}"], capture_output=True, text=True).stdout.count("\n") - 1
before = conns()
st = raw("GET", "/ui/stream?page=" + "T" * 26 + "&path=/ui/feed", {"Cookie": ck, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty"}, rcvbuf=1024)
time.sleep(0.5)
for i in range(6000):
    try: urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{PROXY}/v1/models/{'x' * 200}{i}", headers={"Authorization": "Bearer ek_nope" + str(i)}), timeout=2).read()
    except Exception: pass
time.sleep(1)
print("connections held with a never-reading stream:", conns() - before)
t = time.time(); sh("admin-token", "revoke", name)
for _ in range(60):
    if conns() - before <= 0: break
    time.sleep(0.1)
print("after revoking its admin token, the stream's connection stayed open for %.1f s; connections still held: %d" % (time.time() - t, conns() - before))
