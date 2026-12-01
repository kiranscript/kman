#!/usr/bin/env python3 -I
"""Drive a real browser over WebDriver through the dashboard of a hostile-seeded kman.
usage: INSTANCE=... KMAN=... CHROMEDRIVER=... CHROME_BIN=... GECKODRIVER=... FIREFOX_BIN=... webdriver_hostile.py chrome|firefox ADMINPORT"""
import http.client, json, os, re, subprocess, sys, time
name, PORT = sys.argv[1], int(sys.argv[2])
HOME = os.environ["INSTANCE"] + "/home"
D = {"chrome": (os.environ["CHROMEDRIVER"], 19515), "firefox": (os.environ["GECKODRIVER"], 19516)}[name]
env = dict(os.environ, HOME=HOME)
drv = subprocess.Popen([D[0], "--port=%d" % D[1]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=dict(os.environ, PATH=os.path.dirname(os.environ.get("FIREFOX_BIN", "firefox")) + ":" + os.environ["PATH"], MOZ_HEADLESS="1"))
time.sleep(1.5)
def call(method, path, body=None):
    c = http.client.HTTPConnection("127.0.0.1", D[1], timeout=60)
    c.request(method, path, json.dumps(body) if body is not None else None, {"Content-Type": "application/json"})
    r = c.getresponse(); d = json.loads(r.read() or b"{}")
    if r.status >= 400: raise RuntimeError(d)
    return d.get("value")
if name == "chrome":
    caps = {"browserName": "chrome", "goog:chromeOptions": {"binary": os.environ["CHROME_BIN"], "args": ["--headless=new", "--no-sandbox", "--window-size=1440,900"]}}
else:
    caps = {"browserName": "firefox", "moz:firefoxOptions": {"binary": os.environ["FIREFOX_BIN"], "args": ["-headless"]}}
sess = call("POST", "/session", {"capabilities": {"alwaysMatch": caps}})["sessionId"]
S = "/session/" + sess
def js(script, *args): return call("POST", S + "/execute/sync", {"script": script, "args": list(args)})
out = subprocess.run([os.environ["KMAN"], "dashboard", "--print-link"], capture_output=True, text=True, env=env).stdout
link = re.search(r"http://kman\.localhost:\d+/ui/login/\S+", out).group(0)
call("POST", S + "/url", {"url": link})
time.sleep(1)
btn = call("POST", S + "/element", {"using": "css selector", "value": "button[type=submit]"})
call("POST", S + "/element/%s/click" % list(btn.values())[0], {})
time.sleep(2)
origin = "http://kman.localhost:%d" % PORT
paths = ["/ui/", "/ui/keys", "/ui/feed", "/ui/audit", "/ui/upstreams", "/ui/keys/canaries", "/ui/keys/known-sources", "/ui/incidents/1", "/ui/prices"]
keys = js("return [...document.querySelectorAll('a[href^=\"/ui/keys/\"]')].map(a => a.getAttribute('href'))")
paths += sorted(set(keys))[:8]
call("POST", S + "/url", {"url": origin + "/ui/keys"}); time.sleep(1.5)
paths += sorted(set(js("return [...document.querySelectorAll('a[href^=\"/ui/keys/\"], a[href^=\"/ui/upstreams/\"], a[href^=\"/ui/incidents/\"]')].map(a => a.getAttribute('href'))")))
paths = list(dict.fromkeys(paths))
results = []
JSCHECK = """
const bad = [...document.querySelectorAll('img, iframe, frame, object, embed, base, meta[http-equiv], [onerror], [onload], a[href^="javascript:" i], [href*="127.0.0.1:18999"], [src*="127.0.0.1:18999"], [action*="127.0.0.1:18999"], [hx-get*="18999"], [hx-post*="18999"], .untrusted *:not(.hidden-char), script:not([src^="/ui/static/"])')].map(e => e.outerHTML.slice(0, 120));
return {pwned: String(window.pwned), bad, violations: window.__v || [], title: document.title.slice(0, 50), len: document.body.textContent.length, payloadShown: document.body.textContent.includes('window.pwned') };
"""
for p in paths:
    call("POST", S + "/url", {"url": origin + p})
    js("window.__v = []; document.addEventListener('securitypolicyviolation', e => window.__v.push(e.violatedDirective + ' ' + e.blockedURI));")
    time.sleep(2.5)
    r = js(JSCHECK)
    r["path"] = p
    results.append(r)
    flag = "OK  " if r["pwned"] == "undefined" and not r["bad"] else "FAIL"
    print(flag, p, "pwned=%s bad=%d violations=%s shown=%s" % (r["pwned"], len(r["bad"]), r["violations"][:3], r["payloadShown"]), r["bad"][:1])
call("DELETE", S)
drv.terminate()
