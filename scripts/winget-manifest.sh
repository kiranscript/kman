#!/bin/sh
# Write the multi-file winget package manifest for a release (best-effort
# manifests for kiranscript.kman in microsoft/winget-pkgs). Both Windows zips
# are pinned by the SHA-256 in the release's checksums.txt.
#
#   sh scripts/winget-manifest.sh v0.4.0 checksums.txt outdir/
#
# release.yml runs it once the verify job has checked the signature.
set -eu

tag=${1:?usage: winget-manifest.sh <tag> <checksums.txt> <outdir>}
checksums=${2:?usage: winget-manifest.sh <tag> <checksums.txt> <outdir>}
outdir=${3:?usage: winget-manifest.sh <tag> <checksums.txt> <outdir>}

if ! printf '%s\n' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
	echo "winget-manifest: $tag is not a semver tag like v0.4.0" >&2
	exit 1
fi
version=${tag#v}
pkg_id="kiranscript.kman"

sum_for() {
	name="kman_${version}_$1.zip"
	sum=$(awk -v name="$name" '$2 == name || $2 == "*" name { print $1; exit }' "$checksums")
	if ! printf '%s\n' "$sum" | grep -Eqx '[0-9a-fA-F]{64}'; then
		echo "winget-manifest: $checksums has no SHA-256 for $name" >&2
		exit 1
	fi
	printf '%s\n' "$sum" | tr '[:lower:]' '[:upper:]'
}

amd64_sum=$(sum_for windows_amd64)
arm64_sum=$(sum_for windows_arm64)

mkdir -p "$outdir"

cat > "$outdir/$pkg_id.yaml" <<EOF
# yaml-language-server: \$schema=https://aka.ms/winget-manifest.version.1.6.0.schema.json
PackageIdentifier: $pkg_id
PackageVersion: $version
DefaultLocale: en-US
ManifestType: version
ManifestVersion: 1.6.0
EOF

cat > "$outdir/$pkg_id.locale.en-US.yaml" <<EOF
# yaml-language-server: \$schema=https://aka.ms/winget-manifest.defaultLocale.1.6.0.schema.json
PackageIdentifier: $pkg_id
PackageVersion: $version
PackageLocale: en-US
Publisher: kiranscript
PublisherUrl: https://github.com/kiranscript
PublisherSupportUrl: https://github.com/kiranscript/kman/issues
PackageName: kman
PackageUrl: https://github.com/kiranscript/kman
License: Apache-2.0
LicenseUrl: https://github.com/kiranscript/kman/blob/main/LICENSE
ShortDescription: Key manager and proxy for LLM API keys
Tags:
  - api-key
  - llm
  - proxy
  - security
ReleaseNotesUrl: https://github.com/kiranscript/kman/releases/tag/$tag
ManifestType: defaultLocale
ManifestVersion: 1.6.0
EOF

cat > "$outdir/$pkg_id.installer.yaml" <<EOF
# yaml-language-server: \$schema=https://aka.ms/winget-manifest.installer.1.6.0.schema.json
PackageIdentifier: $pkg_id
PackageVersion: $version
InstallerType: zip
NestedInstallerType: portable
NestedInstallerFiles:
  - RelativeFilePath: kman.exe
    PortableCommandAlias: kman
Installers:
  - Architecture: x64
    InstallerUrl: https://github.com/kiranscript/kman/releases/download/$tag/kman_${version}_windows_amd64.zip
    InstallerSha256: $amd64_sum
  - Architecture: arm64
    InstallerUrl: https://github.com/kiranscript/kman/releases/download/$tag/kman_${version}_windows_arm64.zip
    InstallerSha256: $arm64_sum
ManifestType: installer
ManifestVersion: 1.6.0
EOF
