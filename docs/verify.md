# Verify a kman release

Every kman release is built by one GitHub Actions workflow, `release.yml`, from a pushed tag. Each release proves where it came from in three ways:

- **A cosign signature on `checksums.txt`**, made keylessly with Sigstore. `checksums.txt` lists the SHA-256 of every archive, package and SBOM, so one signature covers them all.
- **GitHub artifact attestations** (SLSA Build L2 provenance) for every archive, the source archive and the image, plus an SPDX 2.3 SBOM attestation for each archive listing the bundled Node.js runtime and bundled server/dashboard npm packages. An offline copy of every attestation is attached as `kman_<version>.intoto.jsonl`.
- **An immutable GitHub release**, which GitHub attests itself. Its assets and tag cannot change after publishing.

Whichever you check, check it against this exact identity, with the tag you are installing:

- Identity: `https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/<tag>`
- Issuer: `https://token.actions.githubusercontent.com`

A different identity, or a pattern in place of the tag, accepts a signature from some other workflow or ref. `install.sh` does the first two checks for you (see the end of this page).

You need [cosign](https://docs.sigstore.dev/cosign/system_config/installation/) v3 or [gh](https://cli.github.com/) 2.49 or later (for `gh attestation`). Set the release you are checking:

```sh
TAG=v0.4.0   # the release you are checking
V=${TAG#v}   # archive names use the version without the v
```

The commands below are the ones the post-release job in `release.yml` runs against every release, through `scripts/verify-release.sh`. Change them only together with what they check.

<!-- verify:begin -->

### Download

Download one archive, the checksums, the signature and the attestation bundle:

```sh
gh release download "$TAG" -R kiranscript/kman \
  -p "kman_${V}_linux_amd64.tar.gz" \
  -p checksums.txt -p checksums.txt.sigstore.json -p "kman_${V}.intoto.jsonl"
```

Without gh, download the same files from `https://github.com/kiranscript/kman/releases/download/<tag>/<file>`.

### The signature, with cosign

Verify `checksums.txt`, then check the archive against it:

```sh
cosign verify-blob checksums.txt \
  --bundle checksums.txt.sigstore.json \
  --certificate-identity "https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/$TAG" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum --ignore-missing -c checksums.txt
```

On macOS, use `shasum -a 256 --ignore-missing -c checksums.txt`.

### The provenance, with gh

Verify the archive's build provenance, online and then from the attached bundle:

```sh
gh attestation verify "kman_${V}_linux_amd64.tar.gz" -R kiranscript/kman \
  --cert-identity "https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/$TAG" \
  --deny-self-hosted-runners
gh attestation verify "kman_${V}_linux_amd64.tar.gz" -R kiranscript/kman \
  --bundle "kman_${V}.intoto.jsonl" \
  --cert-identity "https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/$TAG" \
  --deny-self-hosted-runners
```

### The SBOM

The archive's SPDX 2.3 SBOM is attached as `kman_<version>_<os>_<arch>.tar.gz.spdx.json` and attested:

```sh
gh attestation verify "kman_${V}_linux_amd64.tar.gz" -R kiranscript/kman \
  --predicate-type https://spdx.dev/Document/v2.3 \
  --cert-identity "https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/$TAG"
```

### The release itself

GitHub's own attestation of the immutable release, its tag and the asset:

```sh
gh release verify "$TAG" -R kiranscript/kman
gh release verify-asset "$TAG" "kman_${V}_linux_amd64.tar.gz" -R kiranscript/kman
```

### The image

The image `ghcr.io/kiranscript/kman` is signed by digest and has its provenance stored in the registry. Verify it, then deploy it by digest:

```sh
cosign verify "ghcr.io/kiranscript/kman:$V" \
  --certificate-identity "https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/$TAG" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify "oci://ghcr.io/kiranscript/kman:$V" -R kiranscript/kman \
  --cert-identity "https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/$TAG"
```

<!-- verify:end -->

`latest` points at the newest stable release only. A release candidate (`-rc.N`) never gets it.

## Rebuild it yourself

Node single-file releases are built natively on each target (`linux`, `darwin`, `windows` × `amd64`, `arm64`) with `server/build.mjs`: the official nodejs.org binary pinned in `server/package.json` and SHA-256-verified in `server/node-runtime.json` (checked against Node's GPG-signed `SHASUMS256.txt.asc` by `server/scripts/node-runtime.ts`), `--random-seed=1` for deterministic V8 SEA packaging, commit timestamps, stripped Linux executables, ad-hoc signed macOS binaries, and unsigned Windows `kman.exe`. The post-release `rebuild` job builds all six targets a second time and compares checksums with `scripts/compare-checksums.sh`. To rebuild the executable for your current OS and architecture:

```sh
git clone https://github.com/kiranscript/kman && cd kman && git checkout "$TAG"
node server/scripts/node-runtime.ts
npm --prefix web ci --ignore-scripts && npm --prefix web run build
npm --prefix server ci --ignore-scripts
KMAN_VERSION="$TAG" \
KMAN_COMMIT="$(git rev-parse HEAD)" \
KMAN_DATE="$(TZ=UTC git log -1 --no-show-signature --date=format-local:%Y-%m-%dT%H:%M:%SZ --format=%cd)" \
npm --prefix server run build
```

Then extract the published archive for your target and compare `server/build/kman` (or `server/build/kman.exe`) against the published binary. (Packaging all six targets together with GoReleaser requires every target's binary from its own OS and architecture.)

Runner system tools (`cc` for `kman-harden.node` and the Linux launcher, `strip` on Linux, and `codesign` / linker on macOS) are not pinned by the repository, so an updated runner image can change those bytes; rebuild soon after release or on the same runner image. Source archive SBOMs are not compared (Syft stamps each with a time and a random namespace); archive SBOMs do match.

## What install.sh and install.ps1 check

`install.sh` (Linux/macOS) and `install.ps1` (Windows) always check the archive's SHA-256 against `checksums.txt`. Then:

- With `cosign` installed, they run the `cosign verify-blob` check above against the exact tag identity.
- Otherwise, with `gh` 2.49 or later, they run `gh attestation verify` on the archive with the attached `kman_<version>.intoto.jsonl`, which needs no `gh auth login`.
- With neither, they install with a loud warning. Set `KMAN_REQUIRE_SIGNATURE=1` (`$env:KMAN_REQUIRE_SIGNATURE = "1"` on Windows) to refuse instead.

A failed check stops the install and never falls back to the next verifier. On Linux, `install.sh` also runs `ldd` before replacing any existing binary and exits without installing if `musl` (such as Alpine Linux) is detected or `glibc >= 2.28`, `libstdc++`, `libgcc`, or `libatomic` is missing.

The checksum alone proves only that the download is intact, since it comes from the same release as the archive. Piping an installer directly (`curl … | sh` or `irm … | iex`) trusts GitHub and TLS for the script itself; to verify manually first, download the installer from the tag, inspect it, and run it with `KMAN_VERSION` pinned.
