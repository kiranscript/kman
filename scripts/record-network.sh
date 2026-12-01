#!/bin/sh
# Records every packet a kman session sends off the machine (SPEC §1 invariant
# 6, ADR 0008). Linux only; needs unprivileged user namespaces.
#
#   scripts/record-network.sh ./kman              # nothing configured: expect no packets
#   scripts/record-network.sh ./kman --control    # also use an upstream: expect its lookups
#
# It runs the session in a private network namespace whose only way out is a
# dummy interface (packets sent there go nowhere, and are recorded), so no
# traffic leaves the machine and nothing needs root. Loopback is not recorded:
# kman's own listeners and a local mock upstream live there.
set -eu

if [ "${KMAN_RECORD_INNER:-}" != 1 ]; then
	kman=$(realpath "$1")
	shift
	exec env KMAN_RECORD_INNER=1 KMAN_BIN="$kman" unshare --user --map-root-user --net sh "$0" "$@"
fi

work=$(mktemp -d)
trap 'kill $sniffer $serve $demo 2>/dev/null || true; rm -rf "$work"' EXIT
sniffer= serve= demo=
export HOME="$work/home" XDG_CONFIG_HOME= XDG_DATA_HOME=
mkdir -p "$HOME"
kman=$KMAN_BIN

ip link set lo up
ip link add out0 type dummy
ip link set out0 arp off
ip link set out0 up
ip addr add 10.99.99.1/24 dev out0
ip route add default via 10.99.99.2 dev out0

python3 -I - "$work/packets" <<'PY' &
import socket, struct, sys
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
s.bind(("out0", 0))
out = open(sys.argv[1], "a", buffering=1)
while True:
    frame, (_, _, kind, _, _) = s.recvfrom(65535)
    if kind == socket.PACKET_OUTGOING and len(frame) >= 34 and frame[12:14] == b"\x08\x00":
        proto = frame[23]
        dst = socket.inet_ntoa(frame[30:34])
        port = struct.unpack("!H", frame[36:38])[0] if proto in (6, 17) else 0
        out.write(f"{ {6: 'tcp', 17: 'udp', 1: 'icmp'}.get(proto, proto) } {dst}:{port}\n")
PY
sniffer=$!
touch "$work/packets"
sleep 1

run() { "$kman" "$@" >"$work/out" 2>&1 || { echo "kman $* failed:"; cat "$work/out"; exit 1; }; }

run keygen
run init
"$kman" serve >"$work/serve.log" 2>&1 &
serve=$!
sleep 1.5
run
run version
# A canary, used once through the proxy, opens an incident for the dashboard to
# show and answer. Everything it touches is on loopback.
canary=$("$kman" canary create decoy --planted "the network recorder" --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["secret"])')
python3 -I - "$canary" <<'PYC'
import sys, urllib.error, urllib.request
request = urllib.request.Request("http://127.0.0.1:8080/v1/models", headers={"Authorization": "Bearer " + sys.argv[1]})
try:
    urllib.request.urlopen(request, timeout=5)
    raise SystemExit("a canary was let through")
except urllib.error.HTTPError as refused:
    assert refused.code == 401, refused.code
PYC
sleep 1
run incident show 1
# An upstream on a port of this machine, for the dashboard to make a key on.
printf %s sk-recorder | run upstream add recorder --host 127.0.0.1 --port 9 --no-tls --path '* /**'
run dashboard --print-link
# Dial loopback directly so resolving the browser's reserved .localhost name is
# outside this recorder. The HTTP authority is still the dashboard's origin.
python3 -I - "$work/out" "$canary" <<'PYD'
import html as markup, http.client, re, sys, urllib.parse

canary = sys.argv[2]
with open(sys.argv[1]) as output:
    link = next(line.strip() for line in output if line.startswith("http://"))
origin = urllib.parse.urlsplit(link)
conn = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=5)
headers = {"Host": origin.netloc}
def request(method, path, headers, body=None):
    conn.request(method, path, headers=headers, body=body)
    resp = conn.getresponse()
    resp.read()
    return resp

assert request("GET", origin.path, headers).status == 200
headers.update({"Origin": origin.scheme + "://" + origin.netloc,
                "Content-Type": "application/x-www-form-urlencoded"})
resp = request("POST", origin.path, headers, body="")
assert resp.status == 303
headers["Cookie"] = resp.getheader("Set-Cookie").split(";", 1)[0]
def page(path):
    conn.request("GET", path, headers=headers)
    resp = conn.getresponse()
    assert resp.status == 200, path
    return resp.read().decode()

# What a signed-in page loads and asks for by itself: its files, the two checks
# it makes after losing the server, and its live stream.
html = page("/ui/")
for asset in re.findall(r'(?:src|href)="(/ui/static/[^"]+)"', html):
    page(asset)
for path in ("/ui/keys", "/ui/upstreams", "/ui/feed", "/ui/audit", "/ui/prices",
             "/ui/feed/outcome/refused", "/ui/audit/action/canary.create", "/ui/audit/before/2"):
    page(path)
# A key is reviewed and created from the key pages, read and disabled there, and
# the canary's page is opened.
credential = re.search(r'<option value="(cr_[^"]+)"[^>]*>recorder</option>', page("/ui/keys/new")).group(1)
make = {**headers, "HX-Request": "true", "HX-Target": "pane", "Sec-Fetch-Site": "same-origin"}
assert request("POST", "/ui/keys/new", make, body="step=review&name=recorded&credential=" + credential).status == 200
conn.request("POST", "/ui/keys/new", headers=make, body="step=create&name=recorded&credential=" + credential)
made = conn.getresponse()
assert made.status == 200
key = made.getheader("HX-Replace-Url")
made.read()
assert "Waiting for its first request" in page(key)
# Its policy is edited: the form, a review and the save.
def hidden(text):
    return {name: markup.unescape(value) for name, value in re.findall(r'<input type="hidden" name="([^"]*)" value="([^"]*)"', text)}
def send(path, fields):
    conn.request("POST", path, headers=make, body=urllib.parse.urlencode(fields))
    resp = conn.getresponse()
    assert resp.status == 200, path
    return resp.read().decode()
make = {**headers, "HX-Request": "true", "HX-Target": "pane", "Sec-Fetch-Site": "same-origin"}
review = send(key + "/edit", {**hidden(page(key + "/edit")), "rpm": "60"})
assert "kman key update" in review
assert "Saved." in send(key + "/edit", hidden(review))
assert "kman key disable" in page(key + "/disable")
assert request("POST", key + "/disable", make, body="for_incident=").status == 200
canary_key = canary.split("_")[1]
assert "the network recorder" in page("/ui/keys/" + canary_key)
# A provider is connected in its three steps, waited for, and its credential
# answered as leaked, all from the upstream pages.
page("/ui/upstreams/new")
typed = "step=review&preset=custom&name=connected&base_url=http%3A%2F%2F127.0.0.1%3A9&paths=GET+%2Fv1%2Fmodels"
assert request("POST", "/ui/upstreams/new", make, body=typed).status == 200
assert request("POST", "/ui/upstreams/new", make, body=typed.replace("step=review", "step=create")).status == 200
setup = re.search(r'/ui/upstreams/new/up_[0-9A-Za-z]+', page("/ui/upstreams/connected")).group(0)
assert "kman credential add connected" in page(setup)
assert request("POST", setup + "/credential", make, body="name=connected&secret=sk-recorder-typed").status == 200
credential = re.search(r'<option value="(cr_[^"]+)"', page(setup)).group(1)
conn.request("POST", setup, headers=make, body="step=create&name=first&credential=" + credential)
made = conn.getresponse()
assert made.status == 200
waiting = made.getheader("HX-Replace-Url")
made.read()
assert "Waiting for your app" in page(waiting)
leak = "/ui/upstreams/connected/compromise/" + credential
assert "kman credential compromise connected" in page(leak)
assert request("POST", leak, make, body="confirm_name=connected&secret=sk-recorder-next").status == 200
# Canaries and known sources: the canary that was used is armed again, one is
# made and revoked, and a known source is added and removed.
assert "the network recorder" in page("/ui/keys/canaries")
assert "kman canary reset" in page("/ui/keys/" + canary_key + "/reset")
assert request("POST", "/ui/keys/" + canary_key + "/reset", make, body="").status == 200
assert "name=\"planted\"" in page("/ui/keys/canaries/new")
typed = "planted=the+recorder%27s+page&name=recorded-canary&format=env&base_url=http%3A%2F%2F127.0.0.1%3A8080%2Fv1"
assert request("POST", "/ui/keys/canaries/new", make, body="step=review&" + typed).status == 200
conn.request("POST", "/ui/keys/canaries/new", headers=make, body="step=create&" + typed)
made = conn.getresponse()
assert made.status == 200
planted = made.getheader("HX-Replace-Url")
made.read()
assert "kman key revoke" in page(planted + "/revoke")
assert request("POST", planted + "/revoke", make, body="confirm_name=recorded-canary").status == 200
page("/ui/keys/known-sources/new")
source = "kind=country&value=DE&label=recorder"
assert request("POST", "/ui/keys/known-sources/new", make, body="step=review&" + source).status == 200
assert request("POST", "/ui/keys/known-sources/new", make, body="step=create&" + source).status == 200
assert "recorder" in page("/ui/keys/known-sources")
assert "kman known-source rm 1" in page("/ui/keys/known-sources/1/remove")
assert request("POST", "/ui/keys/known-sources/1/remove", make, body="").status == 200
# Needs attention leads to the incident: its page, a confirmation and the action.
assert "/ui/incidents/1" in html
assert "the network recorder" in page("/ui/incidents/1")
assert "kman incident ack 1" in page("/ui/incidents/1/acknowledge")
change = {**headers, "HX-Request": "true", "HX-Target": "pane", "Sec-Fetch-Site": "same-origin"}
assert request("POST", "/ui/incidents/1/acknowledge", change, body="for_incident=").status == 200
page_id = re.search(r'name="kman-page" content="([A-Z2-7]+)"', html).group(1)
assert request("GET", "/ui/alive?page=" + page_id + "&nonce=" + "n" * 32, {"Host": origin.netloc}).status == 200
assert request("GET", "/ui/session", headers).status == 204
stream = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=5)
stream.request("GET", "/ui/stream?page=" + page_id + "&path=%2Fui%2F", headers=headers)
live = stream.getresponse()
assert live.status == 200
while live.readline() != b"event: ready\n":
    pass
stream.close()
# The live feed, the audit log and the wait for a first request follow the
# server over the same kind of stream.
for path in ("%2Fui%2Ffeed", "%2Fui%2Faudit", urllib.parse.quote(waiting, safe="")):
    stream = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=5)
    stream.request("GET", "/ui/stream?page=" + page_id + "&path=" + path, headers=headers)
    live = stream.getresponse()
    assert live.status == 200, path
    while live.readline() != b"event: ready\n":
        pass
    stream.close()
assert request("POST", "/ui/logout", headers, body="").status == 303
conn.close()
PYD
run settings get
run price list
run key list
run upstream list
run admin-token list
run audit --actor owner --action canary.create
run events --forwarded
run price set some-model --input 1 --output 2 --max-output 100
run price list
if [ "${1:-}" = "--control" ]; then
	printf %s sk-planted | run upstream add openai --preset openai
	key=$("$kman" key create control --upstream openai --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["secret"])')
	# This request makes kman look up and dial api.openai.com: the recorder must see it.
	python3 -I - "$key" <<'PY2' || true
import sys, urllib.request
req = urllib.request.Request("http://127.0.0.1:8080/v1/models", headers={"Authorization": "Bearer " + sys.argv[1]})
try:
    urllib.request.urlopen(req, timeout=15)
except Exception:
    pass
PY2
fi
sleep 1
kill "$serve"; wait "$serve" || true
run rekey
"$kman" serve >"$work/serve.log" 2>&1 &
serve=$!
sleep 1.5
run
kill "$serve"; wait "$serve" || true
sleep 1

# kman demo, from its start to its end: its own install, a mock upstream and a week
# of traffic, all on loopback. A browser's visit is made as above, the decoy's
# incident is answered, and the demo is stopped as Ctrl+C stops it, which must
# leave nothing of it in the temporary directory.
mkdir -p "$work/demo-tmp"
TMPDIR="$work/demo-tmp" "$kman" demo --print-link >"$work/demo.out" 2>&1 &
demo=$!
for _ in $(seq 1 100); do
	grep -q '/ui/login/' "$work/demo.out" && break
	kill -0 "$demo" 2>/dev/null || { echo "kman demo ended early:"; cat "$work/demo.out"; exit 1; }
	sleep 0.3
done
grep -q '/ui/login/' "$work/demo.out" || { echo "kman demo printed no link:"; cat "$work/demo.out"; exit 1; }
python3 -I - "$work/demo.out" <<'PYE'
import http.client, re, sys, urllib.parse

with open(sys.argv[1]) as output:
    link = next(line.strip() for line in output if "/ui/login/" in line)
origin = urllib.parse.urlsplit(link)
conn = http.client.HTTPConnection("127.0.0.1", origin.port, timeout=5)
headers = {"Host": origin.netloc}
def request(method, path, headers, body=None):
    conn.request(method, path, headers=headers, body=body)
    resp = conn.getresponse()
    resp.read()
    return resp
def page(path):
    conn.request("GET", path, headers=headers)
    resp = conn.getresponse()
    assert resp.status == 200, path
    return resp.read().decode()

assert "Sign in" in page(origin.path)
headers.update({"Origin": origin.scheme + "://" + origin.netloc, "Content-Type": "application/x-www-form-urlencoded"})
resp = request("POST", origin.path, headers, body="")
assert resp.status == 303
headers["Cookie"] = resp.getheader("Set-Cookie").split(";", 1)[0]
home = page("/ui/")
assert "DEMO" in home and "A decoy key was just used" in home
for asset in re.findall(r'(?:src|href)="(/ui/static/[^"]+)"', home):
    page(asset)
for path in ("/ui/keys", "/ui/upstreams", "/ui/feed", "/ui/audit", "/ui/keys/canaries"):
    assert "DEMO" in page(path), path
incident = re.search(r'href="(/ui/incidents/[0-9]+)"', home).group(1)
assert "decoy" in page(incident)
change = {**headers, "HX-Request": "true", "HX-Target": "pane", "Sec-Fetch-Site": "same-origin"}
assert "kman incident ack" in page(incident + "/acknowledge")
assert request("POST", incident + "/acknowledge", change, body="for_incident=").status == 200
assert request("POST", "/ui/logout", headers, body="").status == 303
conn.close()
PYE
sleep 1
kill -INT "$demo"; wait "$demo" || { echo "kman demo did not end cleanly:"; cat "$work/demo.out"; exit 1; }
demo=
[ -z "$(ls -A "$work/demo-tmp")" ] || { echo "kman demo left behind: $(ls "$work/demo-tmp")"; exit 1; }

echo "packets sent off the machine: $(wc -l <"$work/packets")"
sort "$work/packets" | uniq -c
