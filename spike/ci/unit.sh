#!/bin/bash
# The packaged unit under real systemd. Run as root on a throwaway machine, never on your own.
set -euo pipefail
cd "$(dirname "$0")/.."
install -m 755 build/kman-spike /usr/bin/kman
install -D -m 755 build/kman-harden.node /usr/lib/kman/kman-harden.node
mkdir -p /etc/kman && install -m 644 out/base/ca.pem /etc/kman/ca.pem
systemd-creds encrypt --name=master.key out/base/config/master.key /etc/kman/master.key.cred
mkdir -p /var/lib/private && chmod 700 /var/lib/private
rm -rf /var/lib/private/kman && mkdir /var/lib/private/kman && cp out/base/data/kman.db /var/lib/private/kman/

# Only what the port needs changes: the command, and the no-outside-programs rule. The CA is the test's own.
unit() { # NAME MODE COMMAND
  local flags="--node-options=--jitless "; [ "$2" = fast ] && flags=""
  sed -e "s#^ExecStart=.*#ExecStart=/usr/bin/kman ${flags}$3#" \
      -e "s#^MemoryDenyWriteExecute=yes#&\nNoExecPaths=/ /run -/dev/hugepages /etc/kman /tmp /var/tmp /dev/shm %S/kman\nExecPaths=/usr/bin/kman /usr/lib/kman -/usr/lib/x86_64-linux-gnu -/usr/lib/aarch64-linux-gnu -/usr/lib64\nEnvironment=SSL_CERT_FILE=/etc/kman/ca.pem#" \
      ../packaging/kman.service > "/etc/systemd/system/$1.service"
  # Fast mode makes machine code while it runs, which is the one restriction it can't have.
  [ "$2" = fast ] && sed -i '/^MemoryDenyWriteExecute=/d; s#^Restart=.*#Restart=no#' "/etc/systemd/system/$1.service"
  return 0
}
serve='serve --proxy 127.0.0.1:28080 --control 127.0.0.1:28081 --data-dir %S/kman'
unit kman safe "$serve"; unit kman-probe-safe safe 'probe'; unit kman-probe-fast fast 'probe'
sed -i 's/^Type=exec/Type=oneshot/; /^Restart/d' /etc/systemd/system/kman-probe-*.service
systemctl daemon-reload
echo "== what differs from the packaged unit"; diff ../packaging/kman.service /etc/systemd/system/kman.service || true
missing=$(grep -vE '^(#|$|ExecStart=)' ../packaging/kman.service | grep -vxFf /etc/systemd/system/kman.service || true)
[ -z "$missing" ] && echo "PASS every other line of the packaged unit is kept" || { echo "FAIL lost: $missing"; exit 1; }

systemctl start kman || { journalctl -u kman --no-pager | tail -40; exit 1; }
for _ in $(seq 100); do [ "$(curl -s -m 1 -o /dev/null -w '%{http_code}' http://127.0.0.1:28080/v1/x || true)" = 401 ] && break; sleep 0.1; done
pid=$(systemctl show -p MainPID --value kman)
echo "== the running process"; ps -o user,pid,args -p "$pid"; grep -E '^(CapEff|NoNewPrivs|Seccomp):' "/proc/$pid/status"; grep 'Max core' "/proc/$pid/limits"; stat -c '%U owns /proc/PID/mem' "/proc/$pid/mem"
[ "$(ps -o user= -p "$pid")" != root ]; grep -q '^CapEff:.*0000000000000000' "/proc/$pid/status"; grep -q '^NoNewPrivs:.*1' "/proc/$pid/status"; grep -q '^Seccomp:.*2' "/proc/$pid/status"; grep -q 'Max core file size *0 *0' "/proc/$pid/limits"; [ "$(stat -c %U "/proc/$pid/mem")" = root ]
systemctl show kman -p DynamicUser,MemoryDenyWriteExecute,NoExecPaths,ExecPaths
node harness/unit.ts
systemctl stop kman
[ "$(systemctl show -p Result --value kman)" = success ] || { echo "FAIL did not stop cleanly"; exit 1; }
echo "PASS stopped cleanly"
node harness/unit.ts saved /var/lib/private/kman/kman.db
journalctl -u kman --no-pager -o cat | tail -12
for m in safe fast; do echo "== the probe in the unit, $m mode"; systemctl start "kman-probe-$m" || { journalctl -u "kman-probe-$m" --no-pager -o cat; exit 1; }; journalctl -u "kman-probe-$m" --no-pager -o cat | grep -vE '^(Starting|Finished)'; journalctl -u "kman-probe-$m" --no-pager -o cat | grep -q 'PROBE OK'; done
# The probe has to be able to fail: without the rule, a program written to the data folder runs.
sed '/^NoExecPaths=/d; /^ExecPaths=/d' /etc/systemd/system/kman-probe-safe.service > /etc/systemd/system/kman-probe-none.service
systemctl daemon-reload; systemctl start kman-probe-none 2>/dev/null || true
journalctl -u kman-probe-none --no-pager -o cat | grep -q '^/var/lib/private/kman: run RAN; .* load LOADED' && echo "PASS without the rule, a program and a library written to the data folder do run" || { journalctl -u kman-probe-none --no-pager -o cat; exit 1; }
