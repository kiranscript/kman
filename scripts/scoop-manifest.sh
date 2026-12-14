#!/bin/sh
# Print the Scoop manifest JSON for a release (best-effort Windows bucket
# manifest for kiranscript/scoop-bucket). It installs the release zip for the
# machine, pinned by the SHA-256 in the release's checksums.txt.
#
#   sh scripts/scoop-manifest.sh v0.4.0 checksums.txt > bucket/kman.json
#
# release.yml runs it once the verify job has checked the signature.
set -eu

tag=${1:?usage: scoop-manifest.sh <tag> <checksums.txt>}
checksums=${2:?usage: scoop-manifest.sh <tag> <checksums.txt>}

if ! printf '%s\n' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
	echo "scoop-manifest: $tag is not a semver tag like v0.4.0" >&2
	exit 1
fi
version=${tag#v}

sum_for() {
	name="kman_${version}_$1.zip"
	sum=$(awk -v name="$name" '$2 == name || $2 == "*" name { print $1; exit }' "$checksums")
	if ! printf '%s\n' "$sum" | grep -Eqx '[0-9a-fA-F]{64}'; then
		echo "scoop-manifest: $checksums has no SHA-256 for $name" >&2
		exit 1
	fi
	printf '%s\n' "$sum" | tr '[:upper:]' '[:lower:]'
}

amd64_sum=$(sum_for windows_amd64)
arm64_sum=$(sum_for windows_arm64)

cat <<MANIFEST
{
  "version": "$version",
  "description": "Key manager and proxy for LLM API keys",
  "homepage": "https://github.com/kiranscript/kman",
  "license": "Apache-2.0",
  "architecture": {
    "64bit": {
      "url": "https://github.com/kiranscript/kman/releases/download/$tag/kman_${version}_windows_amd64.zip",
      "hash": "$amd64_sum"
    },
    "arm64": {
      "url": "https://github.com/kiranscript/kman/releases/download/$tag/kman_${version}_windows_arm64.zip",
      "hash": "$arm64_sum"
    }
  },
  "bin": "kman.exe",
  "checkver": {
    "github": "https://github.com/kiranscript/kman"
  },
  "autoupdate": {
    "architecture": {
      "64bit": {
        "url": "https://github.com/kiranscript/kman/releases/download/v\$version/kman_\$version_windows_amd64.zip"
      },
      "arm64": {
        "url": "https://github.com/kiranscript/kman/releases/download/v\$version/kman_\$version_windows_arm64.zip"
      }
    },
    "hash": {
      "url": "\$baseurl/checksums.txt"
    }
  }
}
MANIFEST
