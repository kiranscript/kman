#!/usr/bin/env python3 -I
import http.client, json, os, re, subprocess, sys, time
name, PORT = sys.argv[1], int(sys.argv[2])
HOME = os.environ["INSTANCE"] + "/home"
D = {"chrome": (os.environ.get("CHROMEDRIVER", ""), 19515), "firefox": (os.environ.get("GECKODRIVER", ""), 19516)}[name]
drv = subprocess.Popen([D[0], "--port=%d" % D[1]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=dict(os.environ, PATH=os.path.dirname(os.environ.get("FIREFOX_BIN", "firefox")) + ":" + os.environ["PATH"], MOZ_HEADLESS="1"))
time.sleep(1.5)
def call(method, path, body=None):
    c = http.client.HTTPConnection("127.0.0.1", D[1], timeout=60)
    c.request(method, path, json.dumps(body) if body is not None else None, {"Content-Type": "application/json"})
    r = c.getresponse(); d = json.loads(r.read() or b"{}")
    if r.status >= 400: raise RuntimeError(d)
    return d.get("value")
caps = {"browserName": "chrome", "goog:chromeOptions": {"binary": os.environ["CHROME_BIN"], "args": ["--headless=new", "--no-sandbox"]}} if name == "chrome" else {"browserName": "firefox", "moz:firefoxOptions": {"binary": os.environ["FIREFOX_BIN"], "args": ["-headless"]}}
sess = call("POST", "/session", {"capabilities": {"alwaysMatch": caps}})["sessionId"]
S = "/session/" + sess
js = lambda s: call("POST", S + "/execute/sync", {"script": s, "args": []})
origin = "http://kman.localhost:%d" % PORT
# A page of the origin that is public and clears nothing itself: reading the storage must not be what clears it.
alive = origin + "/ui/alive?page=" + "A" * 26 + "&nonce=" + "n" * 22
call("POST", S + "/url", {"url": alive}); time.sleep(1)
js("localStorage.setItem('kman-shortcuts','off'); sessionStorage.setItem('s','1');")
print(name, "before:", js("return localStorage.getItem('kman-shortcuts')"))
for how, html in [("img", f'<img src="{origin}/ui/login">'), ("fetch no-cors", f'<script>fetch("{origin}/ui/login",{{mode:"no-cors"}})</script>')]:
    js("localStorage.setItem('kman-shortcuts','off')")
    call("POST", S + "/url", {"url": "data:text/html," + html.replace("<", "%3C").replace(">", "%3E")}); time.sleep(2)
    call("POST", S + "/url", {"url": alive}); time.sleep(1)
    print(name, "after a cross-site", how, ":", js("return localStorage.getItem('kman-shortcuts')"))
call("DELETE", S); drv.terminate()
