#!/usr/bin/env bash
set -euo pipefail

module=$(go list -m)
packages=$(go list ./...)
unit=()
while IFS= read -r pkg; do
  case "$pkg" in
    "$module/e2e"|"$module/gates") ;;
    *) unit+=("$pkg") ;;
  esac
done <<< "$packages"

# The e2e tests build kman in a subprocess and the gates inspect the repo's
# package tree. Go's test result cache can miss changes to those inputs.
go test "$@" "${unit[@]}" &
unit_pid=$!
status=0
go test "$@" -count=1 ./gates ./e2e || status=$?
wait "$unit_pid" || status=$?
exit "$status"
