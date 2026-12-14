# TLS and reverse proxies

By default kman serves plain HTTP on `127.0.0.1`, which is safe because nothing off the machine can reach it. The moment an app or browser on **another machine** talks to kman, virtual keys or dashboard cookies cross a network and need TLS.

Neither reverse-proxy snippet below is exercised beyond kman's listener TLS tests; verify your configuration before relying on it in production.

## Option 1: a reverse proxy in front (recommended)

Run kman on loopback and let Caddy, nginx, or a cloud load balancer terminate TLS and forward to `127.0.0.1:8080`. kman's own listeners stay private and you keep your proxy's certificate automation.

In `kman.yaml`, list your reverse proxy as a **trusted proxy** so kman reads the client's IP from `X-Forwarded-For` instead of treating every request as coming from the proxy:

```yaml
trusted_proxies:
  - 127.0.0.1
```

(Accepts an IP or CIDR such as `10.0.0.0/8`.) Restart kman after editing `kman.yaml`. kman trusts `X-Forwarded-For` only on connections arriving from a listed proxy and walks the header **from the right**, taking the first address not added by a trusted proxy. Without `trusted_proxies`, kman uses the TCP peer IP, which causes the invalid-key throttle (see [Keys, policy and spend](../policy.md#rate-limits)) to treat your entire fleet as one address. `trusted_proxies` applies to the proxy listener only; the dashboard on the admin listener uses `dashboard.trusted_proxies` ([the dashboard guide](dashboard.md#turning-it-off-or-moving-it)).

Before forwarding upstream, kman strips incoming `X-Forwarded-*`, `Forwarded`, `Via`, and `X-Real-Ip` headers so your client address is not leaked to providers.

### Caddy

```
kman.example.com {
	reverse_proxy 127.0.0.1:8080 {
		flush_interval -1
	}
}
```

`flush_interval -1` streams each chunk immediately as it arrives. Caddy sets `X-Forwarded-For` automatically.

### nginx

```nginx
server {
    listen 443 ssl;
    server_name kman.example.com;
    ssl_certificate     /etc/ssl/kman.example.com.pem;
    ssl_certificate_key /etc/ssl/kman.example.com.key;

    client_max_body_size 32m;          # kman refuses over 32 MiB itself

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;           # streams must not wait for a full buffer
        proxy_read_timeout 3600s;      # allow long-running responses
    }
}
```

`proxy_buffering off` and a generous `proxy_read_timeout` prevent buffered/truncated streams.

### Keep the admin listener private

Do not expose the admin listener (`127.0.0.1:8081`) directly to the public internet. If remote access is required, tunnel via SSH (`ssh -L 127.0.0.1:8081:127.0.0.1:8081 -L "[::1]:8081:127.0.0.1:8081" user@host`) or place the dashboard behind TLS, network access controls, `dashboard.url: https://...`, and `dashboard.trusted_proxies` (with `Host` preserved unchanged).

## Option 2: TLS in kman

kman can terminate TLS directly per listener from PEM files:

```yaml
tls:
  proxy:
    cert_file: /etc/kman/proxy.crt
    key_file: /etc/kman/proxy.key
  admin:
    cert_file: /etc/kman/admin.crt
    key_file: /etc/kman/admin.key
```

Each listener needs both files or neither; TLS 1.2 is the minimum. Certificates are loaded at startup, so restart kman after renewal. Listen off loopback with `proxy_listen` and `admin_listen`:

```yaml
proxy_listen: 0.0.0.0:8443
```

**Plain HTTP is refused on a non-loopback admin listener**, unless `tls.admin` is configured or `allow_plain_http: true` indicates TLS termination upstream (as inside Docker bridge networks). The proxy listener carries no such restriction and **will serve plain HTTP off loopback without warning**, so verify your bind addresses carefully. For local-only API sockets, `admin_listen: unix:/run/kman/admin.sock` binds a `0600` Unix domain socket (set `dashboard_listen` to expose the browser UI).

## What a proxy in front changes for kman

- **Limits.** kman rejects bodies over 32 MiB (`request_too_large`), times out bodies stalled for 30 seconds or exceeding 5 minutes, caps concurrent buffered request bodies at 512 MiB (`rate_limited`), closes idle connections after 2 minutes, and limits request headers to 64 KiB. Keep proxy limits at or above these values.
- **Redirects.** kman never follows upstream redirects; same-origin `Location` headers are rewritten to stay on the kman proxy.
- **Health checks.** Probe any proxy path and treat a `401 invalid_key` response from kman as healthy.
