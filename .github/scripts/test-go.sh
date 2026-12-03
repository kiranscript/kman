#!/usr/bin/env bash
set -euo pipefail

e2e=$(go list ./e2e)
packages=$(go list ./...)
unit=()
while IFS= read -r pkg; do
  if [ "$pkg" != "$e2e" ]; then
    unit+=("$pkg")
  fi
done <<< "$packages"

# The e2e test binary launches a separately built kman. Go's test result
# cache doesn't track changes to the sources of that subprocess.
go test "$@" "${unit[@]}" &
unit_pid=$!
status=0
go test "$@" -count=1 ./e2e || status=$?
wait "$unit_pid" || status=$?
exit "$status"
