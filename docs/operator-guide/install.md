# Install kman

kman is one self-contained executable (`kman` / `kman.exe`) bundling its own pinned Node.js runtime and the web dashboard — no separate Node install and no separate UI service. Downloads are about 37–47 MB (92–152 MB installed, depending on platform; [sizes](../releasing.md#sizes-of-the-node-build)). Every release is built by one GitHub Actions workflow from a pushed tag: [Verify a kman release](../verify.md).

| Channel | For | Support |
|---|---|---|
| [`install.sh`](#linux-and-macos-installsh) | Linux and macOS | First-class |
| [`install.ps1`](#windows-installps1) | Windows (`amd64` and `arm64`) | First-class |
| [Release archive](#a-release-archive-by-hand) | Linux, macOS, and Windows | First-class |
| [Docker image and Compose](docker.md) | Containers and servers | First-class |
| [Homebrew](#homebrew) | macOS and Linux with Homebrew | Best effort |
| [Scoop](#scoop-and-winget-windows) and [winget](#scoop-and-winget-windows) | Windows package managers | Best effort |
| [`.deb` and `.rpm`](systemd.md) | Linux servers run by systemd | Best effort |

Releases cover Linux, macOS, and Windows on both `amd64` and `arm64`. Docker images ship for `linux/amd64` and `linux/arm64`.

## System requirements

- **Linux (`amd64`, `arm64`):** The executable dynamically links **`glibc` 2.28 or later**, **`libstdc++`** (`GLIBCXX` 3.4.21 or later), **`libgcc`**, and **`libatomic`**.
  - **Debian, Ubuntu:** `apt-get install libstdc++6 libgcc-s1 libatomic1`
  - **Fedora, RHEL:** `dnf install libstdc++ libgcc libatomic`
  - **openSUSE:** `zypper install libstdc++6 libgcc_s1 libatomic1`
  - **Arch:** `pacman -S gcc-libs`
  - `.deb` and `.rpm` packages declare these dependencies automatically (`apt-get` and `dnf` install them). **Homebrew on Linux** does not declare `libatomic` in its formula, so install the OS `libatomic` package if `kman` fails to load `libatomic.so.1`.
  - **Unsupported musl systems (such as Alpine Linux):** Native Linux binaries do not run on musl-based distributions. `install.sh` detects musl via `ldd` and exits without installing. Use the [Docker image](docker.md) (`ghcr.io/kiranscript/kman`) on Alpine or other musl hosts.
- **macOS (`amd64`, `arm64`):** Self-contained, ad-hoc signed (`codesign --sign -`) so Apple silicon runs it. Not notarized (`install.sh` and Homebrew avoid quarantine).
- **Windows (`amd64`, `arm64`):** Self-contained `kman.exe`, unsigned (`install.ps1` unblocks it for SmartScreen).

## Linux and macOS: install.sh

```sh
curl -fsSL https://raw.githubusercontent.com/kiranscript/kman/main/install.sh | sh
```

It fetches the latest stable release, downloads the archive for your OS and CPU, and **verifies its SHA-256 against `checksums.txt`**. Then it verifies the release signature against the release workflow identity at that tag:

- with `cosign` installed, it checks the signature on `checksums.txt`;
- otherwise, with `gh` 2.49 or later, it verifies the archive's GitHub build attestation (no `gh auth login` required);
- with neither, it installs after printing a warning that only the release checksum was verified. Install `cosign` or `gh` and re-run, or set `KMAN_REQUIRE_SIGNATURE=1` to fail closed.

On Linux, `install.sh` also checks the extracted binary with `ldd` before replacing any existing `kman`. If `musl` is detected or `glibc >= 2.28`, `libstdc++`, `libgcc`, or `libatomic` is missing, it prints what is missing (with the package command to install it) and exits without modifying your system.

`kman` is installed into `/usr/local/bin` if writable, or `~/.local/bin` otherwise (and warns if missing from `PATH`). Environment variables:

| Variable | Meaning |
|---|---|
| `KMAN_VERSION` | Install a specific tag (such as `v0.4.0`) instead of the latest stable release. |
| `KMAN_INSTALL_DIR` | Target bin directory. |
| `KMAN_REQUIRE_SIGNATURE=1` | Refuse to install unless `cosign` or `gh` verifies the signature. |

## Windows: install.ps1

```powershell
irm https://raw.githubusercontent.com/kiranscript/kman/main/install.ps1 | iex
```

`install.ps1`:

- downloads `kman_<version>_windows_amd64.zip` or `kman_<version>_windows_arm64.zip` and `checksums.txt`,
- verifies the archive SHA-256 (and verifies the signature when `cosign` or `gh` is on `PATH`, or fails closed when `$env:KMAN_REQUIRE_SIGNATURE = "1"`),
- unpacks `kman.exe` into `$env:LOCALAPPDATA\Programs\kman` (overridable with `KMAN_INSTALL_DIR`),
- unblocks the file (`Unblock-File`) so Windows SmartScreen does not prompt on execution, and
- adds the install directory to your **User** `PATH` if not already present.

Set `$env:KMAN_VERSION` to install a specific tag. Open a new terminal if needed for the updated `PATH` to apply.

## Homebrew

```sh
brew install kiranscript/tap/kman
```

Installs the release binary from a formula pinned to the signed `checksums.txt` SHA-256 (not a cask, so macOS does not set `com.apple.quarantine`).

## Scoop and winget (Windows)

```powershell
scoop bucket add kiranscript https://github.com/kiranscript/scoop-bucket
scoop install kman
```

Or with winget:

```powershell
winget install kiranscript.kman
```

Both install the `amd64` or `arm64` Windows release zip verified by SHA-256.

## A release archive, by hand

Download the archive for your platform (`kman_<version>_<os>_<arch>.tar.gz` or `kman_<version>_windows_<arch>.zip`) and `checksums.txt` from [GitHub Releases](https://github.com/kiranscript/kman/releases), and [verify them](../verify.md).

### macOS: quarantine attribute

Browser downloads carry `com.apple.quarantine`, causing Gatekeeper to block execution. After verifying the archive checksum and signature:

```sh
tar -xzf kman_0.4.0_darwin_arm64.tar.gz
xattr -d com.apple.quarantine kman
./kman version
```

### Windows: SmartScreen on manual zip downloads

If you download a zip manually in a browser, unblock it before unpacking:

```powershell
Unblock-File .\kman_0.4.0_windows_amd64.zip
Expand-Archive .\kman_0.4.0_windows_amd64.zip -DestinationPath "$env:LOCALAPPDATA\Programs\kman"
```

## Docker, and packages for systemd

See [Docker and Compose](docker.md) and [systemd](systemd.md).

## Running as a background OS service

`kman` on its own launches in the foreground and opens your browser. To keep kman running continuously in the background using your OS service manager (systemd on Linux, launchd on macOS, or Task Scheduler on Windows):

```sh
kman service install
kman service start
kman service status
```

Pass `--system` (with root privileges) on Linux or macOS to manage a system-wide service instead of a per-user service. Stop or remove it later with `kman service stop` and `kman service uninstall`.

**Windows service change:** On Windows, `kman service` uses **Task Scheduler** (starting at user log-on, not at system boot) and no longer runs under the Windows Service Control Manager. Passing `--system` to `kman service install` or `kman service start` refuses and prints the steps to move from an older Go Windows Service:

1. In a terminal opened with **Run as administrator**, remove the Windows service: `kman service uninstall --system`
2. In your own terminal, install and start the task with the same configuration: `kman service install --config-dir "<dir>"` then `kman service start`

`kman service status --system`, `kman service stop --system`, and `kman service uninstall --system` remain available to inspect, stop, and remove a Go Windows service.

**Execution mode:** `kman`, `kman serve`, `kman service`, Docker, macOS, and Windows run in **fast mode** (measured at 128 concurrent streams). Only the packaged `.deb`/`.rpm` systemd service defaults to **safe mode** (measured at 32 concurrent streams), which requires `kman-harden.node` (packaged only in `.deb` and `.rpm`); see [Safe mode and fast mode](systemd.md#safe-mode-and-fast-mode).

## Where kman keeps its files

| | Linux | macOS | Windows |
|---|---|---|---|
| Config & master key (`kman.yaml`, `master.key`) | `~/.config/kman` (or `$XDG_CONFIG_HOME`) | `~/Library/Application Support/kman` (or `~/.config/kman`) | `%APPDATA%\kman` |
| Data directory (`kman.db`) | `~/.local/share/kman` (or `$XDG_DATA_HOME`) | `~/Library/Application Support/kman/data` (or `~/.local/share/kman`) | `%LOCALAPPDATA%\kman` |

Pass `--config-dir` to `kman`, `kman serve`, `kman service`, or `kman reset-password` to use an alternate configuration directory (`data_dir` in `kman.yaml` or `KMAN_DATA_DIR` sets the data directory). The master key is never kept inside the data directory, and `kman serve` refuses to start if it is: see [Key sources](key-sources.md).

## After the install

Run `kman` (or follow the [quickstart](../quickstart.md)) to start the proxy and open the onboarding wizard. To terminate TLS in front of kman, see [TLS and reverse proxies](tls.md).
