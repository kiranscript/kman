#!/usr/bin/env python3 -I
"""OWASP ZAP against a signed-in dashboard of a throwaway kman, on loopback.

usage: INSTANCE=DIR KMAN=... zap_scan.py ADMINPORT baseline|active [OUTDIR]

It signs in with a login link, crawls the dashboard for its addresses, and runs
ghcr.io/zaproxy/zaproxy:stable with that session as a Cookie header and
/ui/logout left out (a scan that signed out would scan nothing). The container
must reach the loopback of the machine kman runs on: on Docker Desktop that is
host.docker.internal, which kman.localhost is mapped to with --add-host
(host-gateway); on Linux with a native Docker, use --network host instead (set
ZAP_NETWORK=host). The scan sends its attacks to the install it is given: use a
throwaway one."""
import html, http.client, os, re, subprocess, sys

INSTANCE = os.environ["INSTANCE"]
os.environ.update(HOME=INSTANCE + "/home", XDG_CONFIG_HOME="", XDG_DATA_HOME="")
PORT, MODE = int(sys.argv[1]), sys.argv[2]
OUT = os.path.abspath(sys.argv[3] if len(sys.argv) > 3 else INSTANCE + "/zap")
os.makedirs(OUT, exist_ok=True)
os.chmod(OUT, 0o777)  # the container's user writes its reports here
base = f"http://kman.localhost:{PORT}"
link = re.search(r"/ui/login/\S+", subprocess.run([os.environ["KMAN"], "dashboard", "--print-link"], capture_output=True, text=True).stdout).group(0)
c = http.client.HTTPConnection("127.0.0.1", PORT)
H = {"Host": f"kman.localhost:{PORT}"}
c.request("POST", link, body="next=%2Fui%2F", headers=dict(H, **{"Content-Type": "application/x-www-form-urlencoded", "Origin": base}))
r = c.getresponse(); r.read()
cookie = re.match(r"(kman_session_\d+=[A-Za-z0-9_-]{43})", r.getheader("Set-Cookie")).group(1)
seen, todo = set(), ["/ui/", "/ui/prices", "/ui/feed/outcome/refused", "/ui/audit/action/key.create"]
while todo:
    u = todo.pop()
    if u in seen:
        continue
    seen.add(u)
    c.request("GET", u, headers=dict(H, Cookie=cookie, Accept="text/html"))
    b = c.getresponse().read().decode(errors="replace")
    todo += [m for m in map(html.unescape, re.findall(r'href="(/ui/[^"#?]*)"', b)) if "/logout" not in m and "/static/" not in m]
network = ["--network", "host"] if os.environ.get("ZAP_NETWORK") == "host" else ["--add-host", "kman.localhost:host-gateway"]
image = "ghcr.io/zaproxy/zaproxy:stable"
if MODE == "baseline":
    z = " ".join(["-config replacer.full_list(0).description=session -config replacer.full_list(0).enabled=true",
                  "-config replacer.full_list(0).matchtype=REQ_HEADER -config replacer.full_list(0).matchstr=Cookie",
                  "-config replacer.full_list(0).regex=false -config replacer.full_list(0).replacement=" + cookie,
                  "-config globalexcludeurl.url_list.url(0).regex=.*/ui/logout.* -config globalexcludeurl.url_list.url(0).description=logout",
                  "-config globalexcludeurl.url_list.url(0).enabled=true"])
    cmd = ["docker", "run", "--rm", *network, "-v", OUT + ":/zap/wrk:rw", image, "zap-baseline.py", "-t", base + "/ui/", "-J", "baseline.json", "-r", "baseline.html", "-I", "-z", z]
else:
    plan = f'''env:
  contexts:
  - name: kman
    urls: ["{base}/ui/"]
    includePaths: ["{base}/ui/.*"]
    excludePaths: [".*/ui/logout.*"]
  parameters: {{failOnError: false, progressToStdout: true}}
jobs:
- type: replacer
  rules:
  - {{description: session, matchType: req_header, matchString: Cookie, matchRegex: false, replacementString: "{cookie}"}}
- type: requestor
  requests:
''' + "".join(f"  - {{url: {base}{u}, method: GET, responseCode: 200}}\n" for u in sorted(seen)) + f'''- type: spider
  parameters: {{context: kman, maxDuration: 3, maxDepth: 6}}
- type: passiveScan-wait
  parameters: {{maxDuration: 5}}
- type: activeScan
  parameters: {{context: kman, maxRuleDurationInMins: 2, maxScanDurationInMins: 25, threadPerHost: 2}}
- type: passiveScan-wait
  parameters: {{maxDuration: 5}}
- type: report
  parameters: {{template: traditional-json, reportDir: /zap/wrk/, reportFile: active.json, reportTitle: kman dashboard, signed in}}
- type: report
  parameters: {{template: traditional-html, reportDir: /zap/wrk/, reportFile: active.html, reportTitle: kman dashboard, signed in}}
'''
    open(OUT + "/plan.yaml", "w").write(plan)
    cmd = ["docker", "run", "--rm", *network, "-v", OUT + ":/zap/wrk:rw", image, "zap.sh", "-cmd", "-autorun", "/zap/wrk/plan.yaml"]
print(f"{len(seen)} dashboard addresses; reports go to {OUT}", flush=True)
sys.exit(subprocess.run(cmd).returncode)
