# Security policy

## Reporting a vulnerability

**Report it privately**, through GitHub's private vulnerability reporting: open the [Security tab](https://github.com/kiranscript/kman/security) of this repository and choose **Report a vulnerability**, or go straight to <https://github.com/kiranscript/kman/security/advisories/new>. Please do not open a public issue or pull request for a vulnerability.

Say what you found, the version (`kman version`), and how to reproduce it. A proof of concept helps; a real credential or a real key never does, so use made-up ones.

**What to expect:**

- an acknowledgement within **7 days**;
- a fix, and a public disclosure, within **90 days** of your report.

## What counts

Anything that breaks what kman promises: a credential, a virtual key's secret, an admin token or the master key reaching somewhere it should not (the [invariants](SPEC.md#1-invariants) say what that is); a capped or allowlisted key getting a request through unmetered; a disabled, revoked or expired key still working; a way to hold the proxy's memory or connections without a valid key; a flaw in how a release is built, signed or installed. [The threat model](THREAT-MODEL.md) says what kman does and does not defend against, and lists the limits we already know, so you can tell a gap from a design choice. If in doubt, report it.

## Supported versions

The **latest release** gets fixes. Before v1.0.0 there is no support for older ones, so upgrade ([how](docs/operator-guide/upgrade.md)). After v1.0.0 the latest minor release is supported.

## Verify what you install

Every release is signed and attested, and `install.sh` checks it for you. To check one yourself, with the exact commands and the signing identity to check against, see **[docs/verify.md](docs/verify.md)**.

## Bundled Node.js runtime updates

kman ships as a single-file executable embedding a pinned Node.js runtime (operators do not install or update Node separately). The exact version and all six target executable SHA-256 digests are pinned in `server/package.json` and `server/node-runtime.json`, verified against Node's GPG-signed `SHASUMS256.txt.asc` by `server/scripts/node-runtime.ts`.

- `.github/workflows/node-version.yml` checks nodejs.org daily via `server/scripts/node-version.ts`, waits 7 days for routine releases, and opens an update pull request immediately for releases marked as security releases.
- Maintainers also monitor Node.js security announcements directly, because nodejs.org's release index can omit the `security` flag (as with Node 26.15.1 / CVE-2026-143945), updating `server/node-runtime.json` via `server/scripts/node-runtime.ts` when needed.
- Any Node.js security fix that affects kman triggers a new signed kman release once CI passes. See [Moving to a newer Node](docs/releasing.md#moving-to-a-newer-node).
