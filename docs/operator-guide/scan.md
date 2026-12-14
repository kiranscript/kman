# Finding leaked and exposed keys

kman separates offline secret scanning in git repositories (via standard scanner configurations) from live hygiene checks inside your running server (**Exposure**).

## Other secret scanners

**No secret scanner detects kman keys by default**, so a key pushed to a repository is not flagged automatically. Pass kman's published ruleset ([`examples/scanners/gitleaks.toml`](../../examples/scanners/gitleaks.toml) or [`examples/scanners/trufflehog.yaml`](../../examples/scanners/trufflehog.yaml)) to gitleaks, Betterleaks, or trufflehog in local hooks and CI:

```sh
curl -fsSLO https://raw.githubusercontent.com/kiranscript/kman/main/examples/scanners/gitleaks.toml
curl -fsSLO https://raw.githubusercontent.com/kiranscript/kman/main/examples/scanners/trufflehog.yaml

gitleaks git --config gitleaks.toml path/to/repo
betterleaks git path/to/repo --config gitleaks.toml
trufflehog git file://path/to/repo --config=trufflehog.yaml
```

- **gitleaks and Betterleaks** add `kman-virtual-key` (`high` severity) and `kman-child-key` (`low` severity) while keeping all built-in rules.
- **trufflehog** reports `CustomRegex` findings named `kman-virtual-key` or `kman-child-key` (unverified; avoid filtering strictly to `--results=verified`).
- **Key identification:** regex rules match the [published pattern](../v0.1.0-scope.md#looking-for-leaked-keys) including the key prefix and ID (`kmn_<keyID>_…`). Look up `<keyID>` in the dashboard under **Keys** (`/ui/keys`) to inspect its status and rotation history before acting:
  - if it is already revoked, expired, or was rotated after the leak occurred, do not rotate the current live secret again;
  - otherwise, **Rotate** or **Revoke** the key from the dashboard (see [Rotating keys](rotation.md));
  - if an upstream provider key leaked rather than a virtual key, follow [Replace a leaked credential](rotation.md#replace-a-leaked-credential).
- **Scanner logs are sensitive:** third-party scanners may print raw matched tokens in stdout/CI artifacts; redact logs and restrict CI log access.

## Exposure findings

Open **Overview** (`/ui/`) or **Keys → Exposure** in the dashboard (or query `GET /admin/v1/exposure`) to audit all active keys for three risk categories:

| Rule | Meaning | Recommended fix |
|---|---|---|
| **Open to every address (`open_to_every_address`)** | Policy has neither `allowed_cidrs` nor `allowed_countries`, allowing a leaked secret from any IP. | Open the key's **Edit policy** page and add `allowed_cidrs` (suggested directly from observed callers when `expose_client_addresses` is on) or `allowed_countries` ([Address locks and GeoIP](geoip.md)). |
| **Never expires (`never_expires`)** | Key has no expiry timestamp (normally prevented by `default_key_ttl` / `max_key_lifetime`). | Set `ttl_seconds` in the key editor or revoke and reissue a bounded key. |
| **Unused for 30 days (`unused`)** | Active key forwarded no requests in the past 30 days (evaluated once hourly usage spans 30 days). | **Disable** the key from the dashboard (reversible with **Enable**) or revoke it if retired. |

Canary keys are intentionally omitted from exposure checks.
