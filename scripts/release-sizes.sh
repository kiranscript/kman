#!/bin/sh
# The size of every file a release offers, to download and once installed, as a
# Markdown table. It fails when one is over the limits of the Node build
# (docs/releasing.md): 60 MB to download, 160 MB on disk, in millions of bytes.
#
#   sh scripts/release-sizes.sh <dist> [<image>...]
#
# It needs GNU tar and unzip, and dpkg-deb, rpm and docker for what they read.
set -eu

dist=${1:?usage: release-sizes.sh <dist> [<image>...]}
shift
max_download=60000000
max_installed=160000000
status=0

row() { # name, bytes to download, bytes installed
	awk -v n="$1" -v d="$2" -v i="$3" 'BEGIN { printf "| %s | %.1f | %.1f |\n", n, d / 1e6, i / 1e6 }'
	if ! [ "$2" -gt 0 ] || ! [ "$3" -gt 0 ]; then
		echo "release-sizes: could not measure $1" >&2
		status=1
	fi
	if [ "$2" -gt $max_download ] || [ "$3" -gt $max_installed ]; then
		echo "release-sizes: $1 is over the limit: $2 bytes to download, $3 installed" >&2
		status=1
	fi
}
bytes() { wc -c <"$1" | tr -d ' '; }
total() { awk '{ s += $3 } END { printf "%d", s }'; } # of tar -tv

echo "| File | Download (MB) | Installed (MB) |"
echo "|---|---|---|"
found=0
for file in "$dist"/kman*; do
	case $file in
	*_linux_*.tar.gz | *_darwin_*.tar.gz) installed=$(tar -tzvf "$file" | total) ;;
	*.zip) installed=$(unzip -l "$file" | awk 'END { print $1 }') ;;
	*.deb) installed=$(dpkg-deb --fsys-tarfile "$file" | tar -tv | total) ;;
	*.rpm)
		command -v rpm >/dev/null 2>&1 || {
			echo "release-sizes: no rpm here to read $file with" >&2
			status=1
			continue
		}
		installed=$(rpm -qp --nosignature --queryformat '%{SIZE}' "$file")
		;;
	*) continue ;; # the source, the SBOMs and the signatures
	esac
	found=$((found + 1))
	row "${file##*/}" "$(bytes "$file")" "$installed"
done
[ "$found" -gt 0 ] || {
	echo "release-sizes: nothing to measure in $dist" >&2
	exit 1
}
# A registry sends each layer compressed, about as gzip does it here.
for image; do
	container=$(docker create "$image")
	row "$image" "$(docker save "$image" | gzip -c | wc -c | tr -d ' ')" "$(docker export "$container" | tar -tv | total)"
	docker rm "$container" >/dev/null
done
exit $status
