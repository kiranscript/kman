# Probes of the security review of v0.4.0

Reusable probes run during [the v0.4.0 security review](../../docs/security-review-v0.4.0.md). Each script starts a throwaway `kman` install in a temporary directory, runs its checks against the compiled binary, and cleans up after itself.

```sh
go build -o /tmp/kman-review ./cmd/kman
python3 scripts/review-v0.4.0/auth_and_boundary_probes.py /tmp/kman-review
python3 scripts/review-v0.4.0/stream_probes.py /tmp/kman-review
```

| Script | What it checks |
|---|---|
| `auth_and_boundary_probes.py` | Security headers & strict CSP, foreign/loopback `Host`, setup token GET idempotency & 20 racing POSTs, cookie attributes & fixation, 9-cookie cap, `/admin/v1/*` and `/metrics` cookie refusal, `/ui/api/*` bearer-token refusal, step-up enforcement on all protected routes, CSRF/Origin checks, `Clear-Site-Data` hygiene on failed auth, online restore rejection & session invalidation, login backoff, `kman reset-password` immediate session revocation, and slow-body listener timeout. |
| `stream_probes.py` | `/ui/api/stream` per-session stream cap (4 max, 5th returns 429) and immediate `event: session_ended` teardown on logout. |
