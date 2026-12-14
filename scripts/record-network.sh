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
mkdir -p "$HOME/.config/kman"
chmod 700 "$HOME/.config/kman"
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

"$kman" keygen >"$work/master.key"
chmod 600 "$work/master.key"
KMAN_MASTER_KEY_FILE="$work/master.key" "$kman" serve >"$work/serve.log" 2>&1 &
serve=$!
for _ in $(seq 1 100); do
	grep -q 'msg="kman is running"' "$work/serve.log" && break
	sleep 0.2
done
run --no-open
run version

python3 -I - "$work/serve.log" "${1:-}" <<'PYD'
import http.client, json, re, sys, urllib.error, urllib.parse, urllib.request

log_text = open(sys.argv[1]).read()
control = sys.argv[2] == "--control"
m = re.search(r'url=(http://kman\.localhost:(\d+)/ui/setup/(\S+))', log_text)
assert m, "no setup URL in serve log:\n" + log_text
port = int(m.group(2))
setup_tok = m.group(3)
origin = f"http://kman.localhost:{port}"

conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
base_hdrs = {"Host": f"kman.localhost:{port}", "Origin": origin, "Sec-Fetch-Site": "same-origin"}

def ui(method, path, body=None, want=200):
    hdrs = dict(base_hdrs)
    if body is not None:
        hdrs["Content-Type"] = "application/json"
        payload = json.dumps(body).encode()
    else:
        payload = None
    conn.request(method, path, body=payload, headers=hdrs)
    resp = conn.getresponse()
    raw = resp.read().decode()
    assert resp.status == want, (method, path, resp.status, raw)
    sc = resp.getheader("Set-Cookie")
    if sc:
        base_hdrs["Cookie"] = sc.split(";", 1)[0]
    return json.loads(raw) if raw.strip().startswith("{") else raw

ui("POST", f"/ui/api/auth/setup/{setup_tok}", {"password": "recorder-password-2026"})
ui("POST", "/ui/api/auth/step-up", {"password": "recorder-password-2026"})
owner = ui("POST", "/ui/api/v1/admin-tokens", {"name": "owner"}, want=201)["secret"]

def adm(method, path, body=None, want=200):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/admin/v1{path}",
        data=(json.dumps(body).encode() if body is not None else None),
        method=method,
        headers={"Authorization": f"Bearer {owner}", **({"Content-Type": "application/json"} if body is not None else {})},
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        assert resp.status == want, (method, path, resp.status)
        raw = resp.read().decode()
        return json.loads(raw) if raw.strip() else {}

for p in ("/ui/", "/ui/api/auth/status", "/ui/api/system/status", "/ui/api/v1/keys", "/ui/api/v1/upstreams",
          "/ui/api/v1/canaries", "/ui/api/v1/incidents", "/ui/api/v1/audit", "/ui/api/v1/prices"):
    ui("GET", p)

canary = adm("POST", "/canaries", {"name": "decoy", "planted": "the network recorder"}, want=201)["secret"]
try:
    urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8080/v1/models", headers={"Authorization": f"Bearer {canary}"}), timeout=5)
    raise SystemExit("a canary was let through")
except urllib.error.HTTPError as refused:
    assert refused.code == 401, refused.code

adm("GET", "/incidents/1")
adm("POST", "/upstreams", {"name": "recorder", "host": "127.0.0.1", "port": 9, "tls": False,
                           "path_allowlist": ["* /**"], "credential": {"name": "main", "secret": "sk-recorder"}}, want=201)
made = adm("POST", "/keys", {"name": "recorded", "upstream": "recorder"}, want=201)
key_id = made["key"]["id"]
adm("PATCH", f"/keys/{key_id}", {"policy": {"rpm_limit": 60}})
adm("POST", f"/keys/{key_id}/disable", {})
adm("POST", f"/canaries/{canary.split('_')[1]}/reset", {})
ks = adm("POST", "/known-sources", {"kind": "country", "value": "DE", "label": "recorder"}, want=201)
adm("DELETE", f"/known-sources/{ks['id']}")
adm("POST", "/incidents/1/acknowledge", {})
adm("PUT", "/price-overrides", {"model": "some-model", "input_micro": 1, "output_micro": 2, "max_output": 100})
adm("GET", "/prices")
adm("GET", "/settings")
adm("GET", "/events?forwarded=true")
adm("GET", "/audit?actor=owner&action=canary.create")

if control:
    adm("POST", "/upstreams", {"name": "openai", "preset": "openai", "credential": {"name": "oa", "secret": "sk-planted"}}, want=201)
    ctl = adm("POST", "/keys", {"name": "control", "upstream": "openai"}, want=201)["secret"]
    try:
        urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8080/v1/models", headers={"Authorization": f"Bearer {ctl}"}), timeout=15)
    except Exception:
        pass

ui("POST", "/ui/api/auth/logout", {})
conn.close()
PYD

kill "$serve"; wait "$serve" || true
"$kman" serve >"$work/serve2.log" 2>&1 &
serve=$!
sleep 1.5
run --no-open
kill "$serve"; wait "$serve" || true
sleep 1

mkdir -p "$work/demo-tmp"
TMPDIR="$work/demo-tmp" "$kman" demo --no-open >"$work/demo.out" 2>&1 &
demo=$!
for _ in $(seq 1 100); do
	grep -q 'kman\.localhost:.*/ui/' "$work/demo.out" && break
	kill -0 "$demo" 2>/dev/null || { echo "kman demo ended early:"; cat "$work/demo.out"; exit 1; }
	sleep 0.3
done
grep -q 'kman\.localhost:.*/ui/' "$work/demo.out" || { echo "kman demo printed no link:"; cat "$work/demo.out"; exit 1; }
python3 -I - "$work/demo.out" <<'PYE'
import http.client, json, re, sys, urllib.parse

link = next(line.strip() for line in open(sys.argv[1]) if "kman.localhost" in line and "/ui/" in line)
u = urllib.parse.urlsplit(link)
origin = f"{u.scheme}://{u.netloc}"
conn = http.client.HTTPConnection("127.0.0.1", u.port, timeout=5)
hdrs = {"Host": u.netloc, "Origin": origin, "Sec-Fetch-Site": "same-origin"}

def req(method, path, body=None, want=200):
    h = dict(hdrs)
    data = json.dumps(body).encode() if body is not None else None
    if data is not None:
        h["Content-Type"] = "application/json"
    conn.request(method, path, body=data, headers=h)
    r = conn.getresponse()
    raw = r.read().decode()
    assert r.status == want, (method, path, r.status, raw)
    sc = r.getheader("Set-Cookie")
    if sc:
        hdrs["Cookie"] = sc.split(";", 1)[0]
    return json.loads(raw) if raw.strip().startswith("{") else raw

assert req("GET", "/ui/api/auth/status")["demo"] is True
req("POST", "/ui/api/auth/demo", {})
incs = req("GET", "/ui/api/v1/incidents?open=true")["incidents"]
assert len(incs) == 3, incs
req("POST", f"/ui/api/v1/incidents/{incs[0]['id']}/acknowledge", {})
req("POST", "/ui/api/auth/logout", {})
conn.close()
PYE
sleep 1
kill -INT "$demo"; wait "$demo" || { echo "kman demo did not end cleanly:"; cat "$work/demo.out"; exit 1; }
demo=
[ -z "$(ls -A "$work/demo-tmp")" ] || { echo "kman demo left behind: $(ls "$work/demo-tmp")"; exit 1; }

echo "packets sent off the machine: $(wc -l <"$work/packets")"
sort "$work/packets" | uniq -c
