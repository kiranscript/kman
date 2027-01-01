# Key sources

kman seals every upstream credential under a **data key**, and the data key under a **master key**. The master key is the single secret that decrypts everything in the data directory, so how it is supplied matters most. A **key source** is where kman reads it from on every startup, recorded as `key_source` in `kman.yaml`.

**The master key never lives in the data directory.** `kman serve` refuses to start if the key file resolves inside it (symlinks followed), because a backup or volume snapshot of the data directory would otherwise carry the key that decrypts it (`allow_key_in_data_dir: true` overrides this; don't use it in production). Keep an offline backup of the master key apart from `kman.db`: without it, sealed credentials cannot be recovered.

| Source | Where the key lives | Good for | Notes |
|---|---|---|---|
| `file` (default) | `master.key` in the config directory (or `KMAN_MASTER_KEY_FILE`), `0600` | Laptops, VMs, mounted Docker secrets | Anyone who can read the file can read stored credentials. |
| `systemd-creds` | Encrypted systemd credential (`master.key.cred`) decrypted by systemd | Linux servers run by systemd 250+ | Tied to the host TPM/machine secret; back up the plaintext key separately offline. |
| `passphrase` | `master.key.sealed` encrypted with Argon2id passphrase | Manually started interactive hosts | Prompts on stderr/stdin at every startup; incompatible with unattended restarts. |
| `env` | `KMAN_MASTER_KEY` environment variable | Platforms injecting secrets via env vars | Exposed via process environment (`docker inspect`, child inheritance); kman warns at every start. |

Generate a fresh key offline at any time with:

```sh
kman keygen
```

## Auto-selection on first run

When `kman` or `kman serve` starts with an uninitialized config directory, it picks the key source automatically:

1. If `$CREDENTIALS_DIRECTORY/master.key` exists -> `systemd-creds`.
2. Else if `KMAN_MASTER_KEY_FILE` is set -> `file` pointing to that mounted secret file (refusing if that path is inside the data directory).
3. Else if `KMAN_MASTER_KEY` is set -> `env`.
4. Outside containers, with none of those set -> creates a new `master.key` (`0600`) in the config directory (`file`). Inside a container with no mounted key/env provided, `kman serve` refuses to generate an ephemeral key inside the container layer and exits with instructions; see [Docker](docker.md).

## `file`

To supply your own key file (for example a Docker secret or pre-generated host key):

```sh
kman keygen > /path/to/master.key
chmod 600 /path/to/master.key
KMAN_MASTER_KEY_FILE=/path/to/master.key kman serve
```

`KMAN_MASTER_KEY_FILE` overrides `master_key_file` in `kman.yaml` for the `file` source.

## `systemd-creds`

kman reads `master.key` from `$CREDENTIALS_DIRECTORY`, populated by systemd's `LoadCredentialEncrypted=`. See [systemd](systemd.md) for setup commands. Because `.cred` files bind to the machine key, keep a copy of the plaintext key output by `kman keygen` in an offline secret vault.

## `passphrase`

For installations configured with `key_source: passphrase` and a sealed `master.key.sealed` file (`vault.SealMasterKey`), `kman serve` and `kman reset-password` prompt interactively for the passphrase on startup. Because stdin must be a terminal, background service managers cannot unlock a `passphrase` install automatically.

## `env`

```sh
export KMAN_MASTER_KEY="$(kman keygen)"
kman serve
```

Reads one line of base64 from `KMAN_MASTER_KEY`. Because child processes and inspection tools (`ps`, orchestrator UIs, `docker inspect`) can read process environments before process hardening runs, prefer `file` or `systemd-creds` wherever possible.

## Rotating the master key (online rekey)

When using file-backed master keys, you can rekey both the master key and the internal data key **online without stopping the proxy** in the dashboard under **Maintenance → Rekey master key** (requires password step-up, writes the new key file, re-seals every credential in one database transaction, swaps the live vault atomically, and destroys residual SQLite pages). See [Upgrade, rekey and old copies](upgrade.md#replace-the-master-key) for rotation and pre-rekey backup disposal.

## Process hardening

When unlocking the master key, kman disables OS core dumps and (`prctl(PR_SET_DUMPABLE, 0)` on Linux) blocks same-user `ptrace` / `/proc/<pid>/mem` reads — via `node:ffi` in fast mode and the bundled `kman-harden.node` add-on in safe mode — then wipes key material after unwrapping. At the Node.js runtime boundary, `NODE_OPTIONS` is ignored, `SIGUSR1` is disabled, `NODE_*` variables are stripped via `execve` on Linux/macOS (on Windows, `NODE_TLS_REJECT_UNAUTHORIZED` is cleared and `NODE_COMPILE_CACHE` or logging/coverage variables such as `NODE_DEBUG` cause startup refusal), and only `--node-options=--jitless` is accepted on the command line. Windows does not expose core-dump or dumpability locks. Passing `--allow-debug` to `kman`, `kman serve`, `kman service install`, or `kman reset-password` disables process hardening for debugging; never enable it in production. See [Threat model](../../THREAT-MODEL.md).
