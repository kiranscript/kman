#!/bin/sh
# Puts hostile text where an operator or someone with no key can put it, through
# the real binary: a key's note, a canary's planted place, known sources' labels,
# and the method and path of requests (as events and as an incident keep them).
# Start listener.py first: anything that reaches it is a request a payload made.
#
#   INSTANCE=DIR KMAN=... scripts/review-v0.3.0/seed_hostile.sh PROXYPORT
set -eu
here=$(cd "$(dirname "$0")" && pwd)
export HOME=$INSTANCE/home XDG_CONFIG_HOME= XDG_DATA_HOME=
P=$1; CB=http://127.0.0.1:18999
cd "$INSTANCE"
KID=$(python3 -c "import json;print(json.load(open('web.json'))['key']['id'])")
note=$(printf "<script>window.pwned=1</script>\"><img src=$CB/img/note onerror=\"window.pwned=1\"></bdi><div hx-get=\"$CB/hx/note\" hx-trigger=\"load\">h</div>‮ {{.S}} \${7*7}")
"$KMAN" key update "$KID" --note "$note" > /dev/null
"$KMAN" canary create decoy2 --planted "<script>window.pwned=1</script><img src=$CB/img/pl onerror=window.pwned=1></bdi><iframe src=$CB/f/pl></iframe>$(printf '‮')ev" > /dev/null
"$KMAN" known-source add client 'curl/8' --label '"><img src=//127.0.0.1:18999/l onerror=x>' > /dev/null
"$KMAN" known-source add country 'DE' --label '<b hx-get=/ui/pwned hx-trigger=load>' > /dev/null
"$KMAN" known-source add asn '64500' --label '</bdi><script>window.pwned=1</script>' > /dev/null
PATHP=$(python3 -c "
import sys, urllib.parse
sys.path.insert(0, '$here')
from payload import payload
print(urllib.parse.quote(payload('path')[:230], safe=''))")
for k in "$(cat worker.secret)" "$(cat canary.secret)" "ek_nope_$$"; do
	curl -s -o /dev/null -X PROP-FIND -H "Authorization: Bearer $k" -H 'Content-Type: application/json' -d '{}' "http://127.0.0.1:$P/v1/chat/completions/$PATHP"
	curl -s -o /dev/null -H "Authorization: Bearer $k" "http://127.0.0.1:$P/v1/models/$PATHP?x=$PATHP"
done
sleep 7
