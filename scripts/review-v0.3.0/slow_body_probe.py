#!/usr/bin/env python3 -I
"""Slow bodies: unauthenticated connections held on the dashboard listener.
usage: INSTANCE=DIR KMAN=... slow_body_probe.py ADMINPORT CONNECTIONS SECONDS [login|link|unauth-ui|admin]"""
import os as _os
INSTANCE = _os.environ["INSTANCE"]  # the throwaway install under test: mkinstall.sh made it
_os.environ.update(HOME=INSTANCE + "/home", XDG_CONFIG_HOME="", XDG_DATA_HOME="")
import os, socket, sys, time

PORT, N, SECS = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
HOST = f"kman.localhost:{PORT}"


def rss():
    for line in open(open(INSTANCE + "/kman.pid").read().strip().join(["/proc/", "/status"])):
        if line.startswith("VmRSS"):
            return int(line.split()[1])


def fds():
    import subprocess
    return subprocess.run(["ss", "-tn", "state", "established", f"sport = :{PORT}"], capture_output=True, text=True).stdout.count("\n") - 1


kind = sys.argv[4] if len(sys.argv) > 4 else "login"
paths = {"login": "/ui/login", "link": "/ui/login/" + "A" * 43, "unauth-ui": "/ui/keys/new", "admin": "/admin/v1/keys"}
base, f0 = rss(), fds()
socks = []
for i in range(N):
    s = socket.socket()
    s.connect(("127.0.0.1", PORT))
    s.sendall((f"POST {paths[kind]} HTTP/1.1\r\nHost: {HOST}\r\nContent-Type: application/x-www-form-urlencoded\r\nSec-Fetch-Site: same-origin\r\nOrigin: http://{HOST}\r\nContent-Length: 4000\r\n\r\ntoken=ab").encode())
    socks.append(s)
time.sleep(2)
print(f"{kind}: {N} connections with a partial body: rss {base} -> {rss()} kB, fds {f0} -> {fds()}")
time.sleep(SECS)
alive = 0
for s in socks:
    s.settimeout(0.01)
    try:
        d = s.recv(1)
        if d != b"":
            # a response arrived but the connection is open still
            alive += 1
    except socket.timeout:
        alive += 1
    except OSError:
        pass
print(f"after {SECS} s: {alive}/{N} connections still open; rss {rss()} kB, fds {fds()}")
for s in socks:
    s.close()
