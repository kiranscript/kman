# systemd, `.deb` and `.rpm`

Release packages (`kman_<version>_linux_<arch>.deb` / `.rpm`) install `/usr/bin/kman` and a hardened `kman.service` unit running `DynamicUser=yes` and `systemd-creds` (`StateDirectory=kman` -> `/var/lib/kman` / `/var/lib/private/kman`). On first start, `kman serve --config-dir %S/kman` auto-initializes the store using the encrypted systemd credential.

## Package install & setup

Download and [verify](../verify.md) the `.deb` or `.rpm` package (systemd 250+ required for `systemd-creds`), install it, encrypt a generated master key, and start the service:

```sh
dpkg -i kman_0.4.0_linux_amd64.deb    # or: rpm -i kman-0.4.0-1.x86_64.rpm
```

As root, generate and encrypt the master key into `/etc/kman/master.key.cred`, then enable and start `kman`:

<!-- systemd:begin -->

```sh
install -d -m 0700 /etc/kman
kman keygen | systemd-creds encrypt --name=master.key - /etc/kman/master.key.cred
systemctl enable --now kman
```

<!-- systemd:end -->

`kman keygen | systemd-creds encrypt ...` streams the freshly generated key straight into systemd encryption without writing plaintext key material to `/etc/kman`. **Back up the plaintext key offline** (e.g., generate to a temp pipe/password manager before piping to `systemd-creds encrypt`), because `.cred` files are sealed to this host's TPM/machine secret.

Inspect the startup logs to grab the one-time browser setup URL:

```sh
journalctl -u kman -n 30 --no-pager
```

Forward port `8081` over SSH (`ssh -L 127.0.0.1:8081:127.0.0.1:8081 -L "[::1]:8081:127.0.0.1:8081" user@host`) and open the setup link in your browser to finish onboarding.

## User or system service via `kman service`

On systems where you install `kman` via `install.sh` rather than `.deb`/`.rpm`, register a systemd user or system service directly:

```sh
kman service install        # or add --system as root
kman service start
kman service status
```

## Replacing config (`kman.yaml`)

`kman.service` passes `--config-dir %S/kman`, so `kman.yaml` lives in `/var/lib/kman/kman.yaml` (auto-created on first boot with `key_source: systemd-creds`, `proxy_listen: 127.0.0.1:8080`, `admin_listen: 127.0.0.1:8081`). Edit it if changing listeners, TLS, or `trusted_proxies`, then `systemctl restart kman`.

## Replace the master key

Generate a new key, pipe it into a staged `/etc/kman/master.key.cred.next` (backing up the plaintext key offline), move it into place over `/etc/kman/master.key.cred` when rotating to a file-backed key or rekey via the dashboard before restarting under the updated credential. Because `.cred` files bind to the machine secret, destroy pre-rekey database snapshots if rotating after a host compromise ([Old copies keep the old key](upgrade.md#replace-the-master-key)).
