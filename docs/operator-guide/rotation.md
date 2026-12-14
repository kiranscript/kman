# Rotating keys and replacing a leaked credential

Two workflows respond to a leak — rotating a single virtual key or replacing a compromised upstream provider credential. Each executes in a single database transaction, takes effect on the next request without restarting kman, and is audited.

## Rotate a key

In the dashboard on the key's detail page (`/ui/keys/<id>`), click **Rotate secret** (or call `POST /admin/v1/keys/{id}/rotate` in the [admin API](../admin-api/README.md)):

- **Identity & policy stay intact:** the key keeps its ID, spend counters, policy, expiry, known places, and audit history; only the `kmn_…` secret changes, displayed once.
- **Immediate vs. grace period:** leaving grace empty (`0`) invalidates the old secret immediately at the next request. Setting a `grace` duration (up to 30 days) lets both the old and new secrets work simultaneously while apps roll over.
- **At most two active secrets:** rotating again before an earlier grace expires ends the older secret immediately.
- **Retired secret watching:** once any grace finishes, the old secret's hash is retained for 30 days. Any subsequent attempt to use it fails with `401 invalid_key` and raises a [`retired_secret` incident](incidents.md#an-old-secret-used-again).
- **Preconditions:** revoked keys cannot be rotated; rotating a disabled key preserves its disabled state; rotating never extends expiry. When resolving an incident, check **Resolve incident** (passes `incident_id`) to record the rotation on the incident timeline and close it as `confirmed`.

## Replace a leaked credential

In the dashboard under **Upstreams & Credentials**, click **Compromise / rotate leaked credential** on the credential (or call `POST /admin/v1/credentials/{ref}/compromise`, with optional `incident_id`):

1. **First revoke the leaked key at the provider** and generate a new provider API key (kman never contacts provider account portals).
2. Submit the new provider credential to kman.
3. In one atomic transaction, kman seals the replacement credential **and immediately rotates every non-revoked virtual key bound to it with zero grace**, displaying each app's new `kmn_…` secret once. If anything fails, nothing changes.

To replace a provider secret without rotating existing virtual keys (routine key hygiene when nothing leaked), use **Edit credential** (`PATCH /admin/v1/credentials/{ref}`).

See also [CLI reference](../cli.md) and [Admin API reference](../admin-api/README.md).
