#!/bin/sh
# What .goreleaser.node.yaml runs in the place of go. Node can only be built into
# kman on the system it is for, so each executable is made on its own runner
# beforehand (server/build.mjs) and is waiting in server/release/<os>/<arch>/.
# This hands it to GoReleaser. Importing executables is a GoReleaser Pro feature.
#
#   prebuilt.sh list -m                       GoReleaser asks for a Go module: there is none
#   prebuilt.sh build ... -o <file> <main>    with GOOS and GOARCH set
set -eu

if [ "$1" = list ]; then
	echo command-line-arguments # as go says it
	exit 0
fi
while [ "$1" != -o ]; do shift; done
exe=
[ "$GOOS" != windows ] || exe=.exe
install -m 755 "server/release/$GOOS/$GOARCH/kman$exe" "$2"
