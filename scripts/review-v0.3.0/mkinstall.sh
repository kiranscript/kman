#!/bin/sh
# A throwaway kman for the probes: its own home, listeners on the ports given, a
# mock upstream, two keys, a canary that has been used (so there is an incident)
# and some requests. Probe only an install this makes.
#
#   KMAN=/path/to/kman scripts/review-v0.3.0/mkinstall.sh DIR ADMINPORT PROXYPORT MOCKPORT
#
# DIR is the INSTANCE the other scripts take. Stop it with
#   kill $(cat DIR/kman.pid DIR/mock.pid)
set -eu
D=$1; A=$2; P=$3; M=$4
here=$(cd "$(dirname "$0")" && pwd)
rm -rf "$D"; mkdir -p "$D/home"; D=$(cd "$D" && pwd)
export HOME=$D/home XDG_CONFIG_HOME= XDG_DATA_HOME=
cd "$D"
"$KMAN" init > init.out 2>&1
sed -i "s/127.0.0.1:8080/127.0.0.1:$P/; s/127.0.0.1:8081/127.0.0.1:$A/" "$HOME/.config/kman/kman.yaml"
sed -i "s/127.0.0.1:8081/127.0.0.1:$A/" "$HOME/.config/kman/credentials.json"
sed "s/18590/$M/" "$here/mock.py" > mock.py
nohup python3 -I mock.py > mock.log 2>&1 &
echo $! > mock.pid
nohup "$KMAN" serve > serve.log 2>&1 &
echo $! > kman.pid
sleep 2
printf %s sk-seed-AAAAAAAAAAAAAAAAAAAAAAAAAAAA | "$KMAN" upstream add mock --host 127.0.0.1 --port "$M" --no-tls --path '* /**' > /dev/null
"$KMAN" key create web --upstream mock --json > web.json
"$KMAN" key create worker --upstream mock --note "second key" --tag prod --json | python3 -c "import json,sys; print(json.load(sys.stdin)['secret'])" > worker.secret
"$KMAN" canary create decoy --planted "wiki page" --json | python3 -c "import json,sys; print(json.load(sys.stdin)['secret'])" > canary.secret
for i in 1 2 3; do curl -s -o /dev/null -H "Authorization: Bearer $(cat worker.secret)" -H 'Content-Type: application/json' -d '{"model":"gpt-4o-mini","messages":[]}' "http://127.0.0.1:$P/v1/chat/completions"; done
curl -s -o /dev/null -H "Authorization: Bearer $(cat canary.secret)" "http://127.0.0.1:$P/v1/models"
sleep 6
echo "install in $D: admin 127.0.0.1:$A, proxy 127.0.0.1:$P, upstream 127.0.0.1:$M"
