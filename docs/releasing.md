# Releasing kman

For the maintainer. The checklist is in SPEC §15. This page covers the machinery, the one-time setup, and the exact commands to cut `v0.1.0`.

## Cutting v0.1.0

Everything in the repository is ready: the `v0.1.0` fixture (`internal/store/fixtures/v0.1.0.db`), the final `## [0.1.0]` section of `CHANGELOG.md`, and the release pipeline, which was dry-run locally with GoReleaser (see "Building locally"). What is left needs your GitHub account: making the repository public, its settings, the Homebrew tap, and pushing the tag. Nothing here can be undone cheaply. A `v*` tag cannot be moved or deleted once the rulesets are on, and a published release is immutable, so a mistake after the push means a new tag (`v0.1.1`). Do the steps in order.

### 0. Decisions only you can make

- **Repository name.** The tree says `kiranscript/kman` everywhere. If the repository will move to another owner or name, decide before the tag: the signing identity (`https://github.com/<owner>/<name>/.github/workflows/release.yml@refs/tags/<tag>`) is the repository the release ran in, and installers pin it. Step 1 does the rename.
- **A licence.** Done: Apache-2.0 (`LICENSE`), chosen on 2026-12-02. Archives carry it, and the packages, the image label and the Homebrew formula declare it.
- **`last4`.** SPEC §1.3 and the stored credential `last4` disagree (`docs/security-review-v0.1.0.md`, "Open items decided"). Amend the spec, or take `last4` out of schema `0001`, before the tag: the fixture and the schema are frozen by it.
- **Date.** The changelog heading says `## [0.1.0] - 2026-11-11`. Change the date if you tag on another day (the section is the release notes either way). If you do, nothing else changes.

### 1. Name the repository, in one command

Every command below uses `REPO`:

```sh
export REPO=kiranscript/kman
```

Skip the rest of this step if the name stays as it is. Otherwise rename or transfer the repository on GitHub, then:

```sh
export REPO=<owner>/<name>                      # the new one
git remote set-url origin "https://github.com/$REPO.git"
sh scripts/set-repo.sh "$REPO"                  # rewrites every place listed below
git diff --stat                                 # read it
go build ./... && go test ./... && go -C tools test ./...
git commit -am "Rename the repository to $REPO"       # then a pull request into main, like any change
```

`scripts/set-repo.sh` reads the current name from the module path in `go.mod` and replaces it, and the owner in `<owner>/homebrew-tap` and `<owner>/tap/kman`, in every tracked text file. `tools/releasecheck` runs it on a copy of the tree, builds the copy, and fails if the old owner is still named anywhere, and if the list below is missing a file. GoReleaser takes the repository from the `origin` remote, so `.goreleaser.yaml` names neither owner nor name. The places that name the repository:

- Go: `go.mod`, `tools/go.mod`, `gates/testdata/planted/go.mod` and every `.go` file (the module path in imports, plus `e2e` and `tools/releasecheck` tests that pin URLs and the signing identity).
- Release machinery: `.github/workflows/release.yml` (the image, the tap checkout, the identity in the header), `.github/workflows/release-snapshot.yml`, `.github/workflows/release-node.yml` (the last Go package it upgrades from), `.goreleaser.node.yaml` (the image and its labels), `scripts/apply-repo-settings.sh` (the default `KMAN_REPO`), `scripts/homebrew-formula.sh`, `scripts/scoop-manifest.sh`, `scripts/winget-manifest.sh`, `install.sh`, `install.ps1` (the repositories they download from and the identity they pin), `packaging/kman.service`, `packaging/node/kman.service`, `examples/compose/compose.yaml`, `examples/scanners/gitleaks.toml`, `examples/scanners/trufflehog.yaml`.
- Docs: `README.md`, `SECURITY.md`, `SPEC.md`, `AGENTS.md`, `CHANGELOG.md`, `docs/security-review-v0.3.0.md`, `docs/security-review-v0.4.0.md`, `docs/security-review-v0.5.0.md`, `docs/verify.md`, `docs/releasing.md`, `docs/quickstart.md`, `docs/v0.1.0-scope.md`, `docs/operator-guide/install.md`, `docs/operator-guide/availability.md`, `docs/operator-guide/docker.md`, `docs/operator-guide/systemd.md`, `docs/operator-guide/upgrade.md`, `docs/operator-guide/scan.md`, `docs/adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md`, `docs/adr/0018-the-dashboard-manages-alert-channels.md`, `docs/adr/0024-the-server-moves-to-typescript-on-nodejs.md`.
- The Node server: `server/src/cmd/init.ts`, `server/src/cmd/update.ts`, `server/src/cmd/version.test.ts`, `server/src/main.test.ts`.
- The release tools in TypeScript: `tools/ts/releasecheck/repo.ts`, `tools/ts/release/sbom.ts` (download addresses), `tools/ts/release/rehearse.ts` and `tools/ts/release/release.test.ts` (the signing identity).
- The end-to-end suite: `e2e/ts/install.test.ts`, `e2e/ts/install_ps1.test.ts`, `e2e/ts/quickstart.test.ts`, `e2e/ts/lib/release.ts` (the repository the fake release stands for and the identity the installers pin).
- Web dashboard tests: `web/src/pages/settings/GeneralSettingsTab.test.tsx`.
- Not in the tree, and the script cannot touch: the GitHub repository name itself, the `homebrew-tap` repository (step 5), the Actions secrets, the local `git remote`. GitHub redirects the old name after a rename, but the signing identity and `ghcr.io/<owner>/kman` do not follow a redirect, so do not rely on it. Renaming an account also frees its old username: whoever registers it can take over the old URLs.
- Not changed on purpose: `maintainer: kiranscript <59312528+kiranscript@users.noreply.github.com>` in `.goreleaser.yaml` and `.goreleaser.node.yaml` is a person's noreply address, not the repository. Edit it by hand if the person changes.

Then merge the work onto `main`: PR #57 (`m1-contain` into `main`) and this ticket's branch. CI has not run on the branch yet, so expect to fix what it finds: every job, including `systemd-creds`, `sdk-e2e` and the release snapshot, must be green on `main`. SPEC §15 step 1.

### 2. Last checks on `main`

`docs/v0.1.0-done.md` says which test checks each of M1's done criteria.

```sh
git switch main && git pull --ff-only
sh scripts/check-fixture.sh v0.1.0         # the fixture is committed
sh scripts/release-notes.sh v0.1.0         # the notes the release will carry
go test ./... && go -C tools test ./...
go build -o /tmp/kman ./cmd/kman
sh scripts/record-network.sh /tmp/kman && sh scripts/record-network.sh /tmp/kman --control   # Linux, no root, once per release
```

The live suite (SPEC §15 step 2) does not exist in the repository yet, so there is nothing to run. The 7 medium and 7 low findings in `docs/security-review-v0.1.0.md` have no issues filed yet.

### 3. Make the repository public

```sh
gh repo edit "$REPO" --visibility public --accept-visibility-change-consequences
```

This must come before step 4: on the free plan rulesets need a public repository. Check what is about to become public first (`git log`, the issues, the Actions logs).

### 4. Apply the repository settings

```sh
KMAN_REPO="$REPO" sh scripts/apply-repo-settings.sh            # shows what it will do
KMAN_REPO="$REPO" sh scripts/apply-repo-settings.sh --apply
```

This turns on immutable releases, SHA-pinned actions, Actions opening pull requests, private vulnerability reporting (`SECURITY.md` sends reporters there), and the two tag rulesets in `.github/rulesets/`. Immutable releases must be on before the tag: the post-release job's `gh release verify` fails without them. Re-run it without `--apply`: each `now:` line should read `true` or the ruleset name.

### 5. The Homebrew tap and its deploy key

The `homebrew` job pushes the formula to a tap. Nothing in this repository creates it:

```sh
OWNER=${REPO%%/*}
gh repo create "$OWNER/homebrew-tap" --public --add-readme --description "Homebrew tap for kman"
ssh-keygen -t ed25519 -N "" -C "kman release" -f homebrew-tap-deploy
gh repo deploy-key add homebrew-tap-deploy.pub -R "$OWNER/homebrew-tap" --title "kman release" --allow-write
gh secret set HOMEBREW_TAP_DEPLOY_KEY -R "$REPO" < homebrew-tap-deploy
rm -f homebrew-tap-deploy homebrew-tap-deploy.pub
```

`--add-readme` gives the tap its first commit; the job checks it out, and an empty repository has nothing to check out. A deploy key reaches one repository, unlike a personal access token, and does not expire. Without the tap or the secret, the `homebrew` job fails and `brew` with it; the release itself is already published by then.

### 6. Optional: let price-data and Node pull requests run CI

Pull requests the weekly price-data job and the daily Node version job open use the default token, so CI does not run on them. To change that, make a fine-grained token for this repository with Contents and Pull requests write, then:

```sh
gh secret set PRICE_DATA_TOKEN -R "$REPO"
```

Skip it and close and reopen such a pull request to run CI.

### 7. Push the tag

Only you can: the `v*` ruleset lets admins create tags and no one move or delete one.

```sh
git switch main && git pull --ff-only
git status --short                  # must print nothing
git tag -a v0.1.0 -m "kman v0.1.0"
git push origin v0.1.0
gh run watch -R "$REPO" "$(gh run list -R "$REPO" -w Release -L 1 --json databaseId --jq '.[0].databaseId')"
```

`release.yml` runs: the release job (the fixture check, then notes, govulncheck, GoReleaser, attestations, publishing), then `verify`, `rebuild`, `install`, `homebrew` and `brew` (see "What a tag does"). The `v0.1.0` fixture check fails the job first if the tag's commit has no fixture.

### 8. Verify, and close out

- The post-release jobs must all be green: `gh run list -R "$REPO" -w Release -L 1`. This is the "post-release verification job is green" criterion.
- Run `docs/verify.md` yourself once, from a different machine if you can, against `v0.1.0`.
- `curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | sh` and `brew install ${REPO%%/*}/tap/kman` now work. Until the tag existed, the install URLs in the docs returned 404.
- SPEC §15 step 7: publish the benchmarks at the tag to `docs/benchmarks/v0.1.0.md` (the CI `bench` job runs `go test -bench . -benchmem -count 10 ./...`). Nothing publishes them yet.
- Close #55 and #27 (M1 done criteria: "`v0.1.0` is published, the post-release verification job is green, and the repo is public").

If the release job fails before it publishes, the draft release can be deleted, but the tag cannot be moved: fix the cause and tag `v0.1.1`. If `homebrew` or `brew` fails (a missing tap or key), fix that and re-run only that job; the release is already published.

## One-time setup

The settings and the tap are steps 4 and 5 above. In summary, `scripts/apply-repo-settings.sh` turns on:

- **Immutable releases.** These must be on before the first tag.
- **Require SHA-pinned actions.** `tools/releasecheck` already fails CI on an unpinned action. This setting makes GitHub refuse to run one too.
- **The tag rulesets** in `.github/rulesets/`. Only admins may create a `v*` tag, and no one may move or delete one. Bypass actors skip every rule in a ruleset, so this takes two rulesets. On the free plan, rulesets need a public repo.

## What a tag does

Pushing `vX.Y.Z` or `vX.Y.Z-rc.N` runs `.github/workflows/release.yml`:

1. **release.** Runs govulncheck and the tag's `CHANGELOG.md` section (the `## [X.Y.Z]` heading), which becomes the release notes. Then GoReleaser (`.goreleaser.yaml`) builds the six archives and the source archive with an SPDX 2.3 SBOM for each, the `.deb` and `.rpm` for amd64 and arm64 (with `packaging/kman.service`), and `checksums.txt` signed by cosign. It pushes the image `ghcr.io/kiranscript/kman`, signed by digest, all into a draft release. The job attests the archives, the SBOMs and the image, attaches every attestation as `kman_<version>.intoto.jsonl`, and publishes the draft. `latest` (the image tag and the GitHub release) goes only to a tag without `-`.
2. **verify.** Runs the commands in `docs/verify.md` between `verify:begin` and `verify:end`, exactly as written (`scripts/verify-release.sh`).
3. **rebuild.** Rebuilds the tag from a fresh checkout and compares its archives and packages with the published `checksums.txt` (`scripts/compare-checksums.sh`).
4. **install.** Runs `install.sh` from the tag on Linux and macOS with `KMAN_REQUIRE_SIGNATURE=1`, once with gh and once with cosign, plus a plain install of the latest stable release.
5. **install-windows.** Runs `install.ps1` from the tag on Windows with `KMAN_REQUIRE_SIGNATURE=1`, once with gh and once with cosign, plus a plain install of the latest stable release.
6. **homebrew.** For a stable tag, once **verify** has passed: renders `Formula/kman.rb` from the published `checksums.txt` (`scripts/homebrew-formula.sh`) and pushes it to `kiranscript/homebrew-tap` with the deploy key.
7. **brew.** On macOS, `brew install kiranscript/tap/kman`, checks that nothing it installed carries `com.apple.quarantine`, and runs the formula's test.
8. **windows-packages.** For a stable tag, once **verify** has passed: renders and validates the Scoop (`scripts/scoop-manifest.sh`) and winget (`scripts/winget-manifest.sh`) manifests from `checksums.txt`, uploads them as an artifact, and pushes to `kiranscript/scoop-bucket` when `SCOOP_BUCKET_DEPLOY_KEY` is set.

A pull request that touches the release config runs `.github/workflows/release-snapshot.yml`. It is the same GoReleaser run in snapshot mode, unsigned and unpublished, and it checks that the image runs as UID 65532. It also runs the documented setup steps against what it built: the Compose steps in `docs/operator-guide/docker.md` with the snapshot image, and the systemd steps in `docs/operator-guide/systemd.md` with the `.deb` in a container booted with systemd. It installs the `.rpm` on Fedora and renders the Homebrew formula, Scoop manifest, and winget manifests from the snapshot's checksums.

## Building locally

```sh
goreleaser release --snapshot --clean --skip=sign,docker
```

You need the GoReleaser version pinned in `release.yml`, and Syft for the SBOMs (or add `sbom` to `--skip`). The packages build without Docker. `dist/` is git-ignored. A build output inside the tree would mark the build as modified and change its bytes.

## The release of the Node build

Tags still release the Go build. The Node build ([ADR 0024](adr/0024-the-server-moves-to-typescript-on-nodejs.md)) takes over at the cutover ([#325](https://github.com/kiranscript/kman/issues/325)). Until then `.github/workflows/release-node.yml` rehearses its release on every pull request that touches it. It makes every file a release has today, under the same names, and can't publish: its token only reads, and it has no signing identity, no secrets and no registry login.

1. **dashboard.** Builds the dashboard once, for all targets. It first checks that a release build fails without it.
2. **node-pins.** Checks `server/node-runtime.json` against the release that Node's maintainers signed.
3. **build.** Builds each executable on its own system (`.github/actions/build-node`), twice: the second time on another machine and in another folder. Each one is started. Node can only be built into an executable on the system it is for.
4. **package.** Runs GoReleaser with `.goreleaser.node.yaml` on the first copies. `packaging/node/prebuilt.sh` hands it the finished executables. The job then checks the names, libraries, SBOMs and [sizes](#sizes-of-the-node-build), and tries the image, the `.rpm` and the manifests.
5. **rebuild.** Packages the second copies and compares the checksums, as `release.yml` does with a published tag.
6. **install.** Runs `install.sh` and `install.ps1` unchanged on Linux, macOS and Windows, with gh and with cosign.
7. **upgrade.** Upgrades the last Go `.deb` to the new one under systemd, also with an operator's copy of the old unit, and puts the old package back.

The signatures come from `tools/ts/release/rehearse.ts`, which makes up an authority for the run. A real signature would stay in Sigstore's public log for good. `tools/ts/release/verifiers.ts` makes the `cosign` and `gh` that trust that authority. Everything else they check is the same: the identity `release.yml@refs/tags/<tag>`, the issuer, the log entry and the digests.

### Two builds of one tag

They must match on all six targets, byte for byte:

- Node is pinned by the hash of its executable, not only by version, and `server/build.mjs` takes no other.
- The bundle, the packages and the archives take their times and owners from the commit.
- V8 compiles kman ahead of time in the order of a hash table. `--random-seed=1` fixes that order for the build alone.
- On Windows, Node's own signature is removed before kman goes in. `kman.exe` is unsigned, as today.
- On macOS the signature is an ad-hoc one. It holds hashes and no time.

What is not pinned is the runner's own tools: `cc` (`kman-harden.node` and the launcher), `strip` on Linux, and `codesign` and the linker on macOS. A new runner image can change those bytes, so rebuild a tag soon after its release or on the same image. The dashboard is built once and shared by both copies, so the comparison does not cover it; the `rebuild` job after a real release builds it again. The source archive's SBOM is not compared, as today: Syft stamps it with a time and a random namespace. The archives' SBOMs do match.

### Sizes of the Node build

The limits are 60 MB to download and 160 MB on disk (`scripts/release-sizes.sh`; the **package** job prints the table for each run). In millions of bytes, for the build of 2026-12-26:

| File | Download | Installed |
|---|---|---|
| `linux_amd64.tar.gz` | 45.1 | 124.2 |
| `amd64.deb` | 45.4 | 124.9 |
| `x86_64.rpm` | 46.5 | 124.9 |
| `windows_amd64.zip` | 41.0 | 104.6 |
| Image, amd64 | about 54 | about 152 |
| `linux_arm64.tar.gz`, `.deb`, `.rpm` | about 46 | about 132 |
| `darwin_amd64.tar.gz` | about 47 | about 152 |
| `darwin_arm64.tar.gz` | about 46 | about 149 |
| `windows_arm64.zip` | about 37 | about 92 |

"About" marks an executable that was put together on another system, or an image added up from its layers. Linux is without Node's symbol table (`strip`), which saves 33 MB. macOS keeps its own, and is within the limits with it.

### Building it locally

This makes the files for the system it runs on. GoReleaser needs all six, so locally only the executable is practical:

```sh
npm --prefix web ci --ignore-scripts && npm --prefix web run build
npm --prefix server ci --ignore-scripts
npm --prefix server run build      # server/build/kman, with the Node that server/package.json pins
```

With `KMAN_VERSION`, `KMAN_COMMIT` and `KMAN_DATE` set it is a release build, which fails if the dashboard is missing.

### Moving to a newer Node

A security fix in the bundled Node.js runtime leads to a kman release through this flow:

1. **Detection.** `.github/workflows/node-version.yml` runs `server/scripts/node-version.ts` daily and opens a pull request for the newest release of the pinned major line once it is 7 days old, or immediately when nodejs.org's index marks `"security": true`. Because that index can omit a security flag — Node `26.15.1` fixes a critical flaw in `JSON.parse` (CVE-2026-143945) and is not marked — maintainers also read Node's security announcements directly and bump manually when needed.
2. **Cryptographic verification and pinning (`server/scripts/node-runtime.ts`).** The script downloads `SHASUMS256.txt.asc` and Node's active release keyring (`pubring.kbx`), verifies the signature with `gpgv` against the hardcoded Node releaser primary key fingerprints, verifies each archive's SHA-256, extracts `bin/node` for Linux/macOS (and takes the signed `node.exe` hash for Windows), and records all six executable SHA-256 digests in `server/node-runtime.json`. Run `node server/scripts/node-runtime.ts` directly to verify the committed pins (CI runs this as **node-pins**). For a manual bump, update `engines.node` in `server/package.json` and `server/package-lock.json`, then regenerate `server/node-runtime.json` with `runtimeOf` from `server/scripts/node-runtime.ts`. `server/build.mjs` refuses any Node binary whose version or SHA-256 does not match both files.
3. **Release.** Wait for CI (**node-pins**, the six-target `server` builds/tests, `systemd-unit`, and release checks) to pass and merge the PR. If the Node release includes a security fix affecting kman, record the Node version and CVE(s) in `CHANGELOG.md`, tag a new kman release (`vX.Y.Z`), and push the tag so `release.yml` rebuilds all six targets with the new runtime, updates the SPDX 2.3 SBOMs, signs, and publishes.

### The cutover

For [#325](https://github.com/kiranscript/kman/issues/325). Signing has to stay in `release.yml`, because its path is the identity that installers check:

1. Move `.goreleaser.node.yaml` over `.goreleaser.yaml`, and `packaging/node/Dockerfile` over `Dockerfile`. Change its `snapshot.version_template` only if the dry run no longer sets `KMAN_VERSION`.
2. In `release.yml`, put the jobs **dashboard** and **build** before **release** and **rebuild**, with `KMAN_VERSION` set to the tag, and download their files into `server/release`. Build the second copies after the release, with a dashboard of their own. Take out `setup-go` and govulncheck.
3. Leave the signing and attesting steps as they are. The file names and the list of archives do not change.
4. Confirm "Rebuild it yourself" in `docs/verify.md` (already updated for the Node build) matches the final cutover pipeline.
5. Delete `release-snapshot.yml` and keep this dry run.
6. Say in the release notes what [the systemd guide](operator-guide/systemd.md#upgrading-from-a-go-package) says about upgrades and going back.

## Changing the pipeline

`tools/releasecheck` holds the release config to its rules: SHA pins, read-only defaults, harden-runner, the six targets, reproducibility, one signature, an SBOM and attestation for every archive, the image, and the order of draft and publish. `tools/ts/releasecheck` has the same rules, and `node-release.test.ts` there lists every way the release of the Node build differs from today's. If you change a rule on purpose, change its test in the same PR.
