# systemd, `.deb` and `.rpm`

Release packages (`kman_<version>_linux_<arch>.deb` / `.rpm`) install `/usr/bin/kman` (a small static C launcher), `/usr/lib/kman/kman` (the kman executable), `/usr/lib/kman/kman-harden.node` (safe-mode process-hardening add-on), `/usr/lib/kman/fast-mode.conf`, and a hardened `kman.service` unit running `DynamicUser=yes` and `systemd-creds` (`StateDirectory=kman` -> `/var/lib/kman` / `/var/lib/private/kman`). They require `glibc >= 2.28` and declare `libstdc++`, `libgcc`, and `libatomic` (musl systems such as Alpine Linux are unsupported natively; use the [Docker image](docker.md)). On first start, `kman serve --config-dir %S/kman` auto-initializes the store using the encrypted systemd credential.

## Package install & setup

Download and [verify](../verify.md) the `.deb` or `.rpm` package (systemd 250+ required for `systemd-creds`), install it, encrypt a generated master key, and start the service:

```sh
apt-get install ./kman_0.4.0_amd64.deb    # or: dnf install ./kman-0.4.0-1.x86_64.rpm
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

## Safe mode and fast mode

The packaged service runs in **safe mode** by default: Node's runtime JIT compiler is off (`--node-options=--jitless`), and systemd refuses kman any memory that it could write machine code to and then run (`MemoryDenyWriteExecute=yes`). That costs CPU time and latency when many streams run at once.

| Mode | Where it runs | Measured concurrency | Notes |
|---|---|---|---|
| **Safe mode** (`--node-options=--jitless`) | Default in the packaged `.deb`/`.rpm` `kman.service` | **32 concurrent streams** | Keeps `MemoryDenyWriteExecute=yes` and every other sandbox restriction. Latency rises sharply at 256 streams. |
| **Fast mode** (JIT enabled) | Opt-in drop-in on the packaged unit; default for `kman`, `kman serve`, `kman service`, Docker, macOS, and Windows | **128 concurrent streams** | Meets the published target (p50 < 1 ms, p99 < 5 ms at 128 concurrent). |

kman does not refuse streams above those numbers; they are the loads each mode is measured at ([ADR 0024](../adr/0024-the-server-moves-to-typescript-on-nodejs.md)). If the packaged service is too slow for your traffic, switch it to **fast mode**, as root:

<!-- fast-mode:begin -->

```sh
mkdir -p /etc/systemd/system/kman.service.d
ln -s /usr/lib/kman/fast-mode.conf /etc/systemd/system/kman.service.d/
systemctl daemon-reload
systemctl restart kman
```

<!-- fast-mode:end -->

To go back, delete `/etc/systemd/system/kman.service.d/fast-mode.conf`, then run the last two commands again. The same executable runs both modes, and kman in a terminal, in a container or as a `kman service` always runs in fast mode. Safe mode (`--node-options=--jitless`) requires `/usr/lib/kman/kman-harden.node`, which is shipped only in the `.deb` and `.rpm` packages (standalone release archives, `install.sh`, Homebrew, and the Docker image do not ship it and run in fast mode).

Fast mode removes `MemoryDenyWriteExecute` and nothing else. What it gives up: someone who has already found a way to run code inside kman could then build machine code in memory and run it.

In both modes the service can run and load only `/usr/bin/kman`, `/usr/lib/kman` and the system's library folders. A program, script or library written anywhere else, the data directory and the temporary folders included, does not run, and neither does one held only in memory. The rule is about machine code and programs. It does not stop JavaScript: whoever can already run code inside kman can have it run more.

kman takes no Node option except `--node-options=--jitless`, which is safe mode, and ignores `NODE_OPTIONS`. With any other it exits before it reads the master key. Node acts on its options before kman's own code starts, so a script named with `--require` on the command line has run by then. Only root can change the service's command line, so keep the unit and its drop-ins writable by root alone.

## Upgrading from a Go package

Install the new package over the old one and restart the service, as with any [upgrade](upgrade.md). No file has to be edited, even if you keep your own copy of the unit in `/etc/systemd/system/kman.service`.

`/usr/bin/kman` in these packages is a small launcher for `/usr/lib/kman/kman`. Where memory can't be made executable, Node does not start with its compiler on, so the launcher adds `--node-options=--jitless` there. A copy of the old unit therefore runs kman in safe mode, with every restriction it had.

- **A copied unit misses one new restriction:** the rule that nothing the service wrote can be run (`NoExecPaths=`, `ExecPaths=`, and `SystemCallFilter=~memfd_create:EPERM`). To get it, copy the new unit from `/usr/lib/systemd/system/kman.service` and make your changes again, or keep them in a drop-in (`systemctl edit kman`) and delete the copy.
- **To go back to a Go package,** delete `/etc/systemd/system/kman.service.d/fast-mode.conf` if you made it. Install the old package, then run `systemctl daemon-reload` and `systemctl restart kman`. Without the reload systemd still starts kman with `--node-options`, which the Go build does not know. See [Going back to the Go version](upgrade.md#going-back-to-the-go-version).
- **The packages need `glibc >= 2.28`, `libstdc++`, `libgcc`, and `libatomic`.** `apt-get` and `dnf` install them. `dpkg -i` and `rpm -i` only say which are missing.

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
