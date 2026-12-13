# Install kman from a GitHub release (Windows PowerShell).
#
#   irm https://raw.githubusercontent.com/kiranscript/kman/main/install.ps1 | iex
#
# It always checks the archive's SHA-256 against the release's checksums.txt,
# then verifies the release's signature with cosign or, failing that, gh,
# against the exact identity of release.yml at the tag. Without either it
# installs with a loud warning, unless KMAN_REQUIRE_SIGNATURE=1, which makes
# it refuse.
#
# Environment:
#   KMAN_VERSION            a tag such as v0.4.0 (default: the latest stable release)
#   KMAN_INSTALL_DIR        where kman.exe goes (default: %LOCALAPPDATA%\Programs\kman)
#   KMAN_REQUIRE_SIGNATURE  1 refuses to install unless a signature verified
#   KMAN_RELEASES_URL       the releases base URL, for a mirror or a test
#                           (default: https://github.com/kiranscript/kman/releases);
#                           the signature identity stays pinned to kiranscript/kman
#   KMAN_ARCH               override architecture (amd64 or arm64)
#   KMAN_NO_MODIFY_PATH     1 skips modifying the persistent user PATH
[CmdletBinding()]
param(
    [switch]$NoModifyPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ProgressPreference = 'SilentlyContinue'

if (([Net.ServicePointManager]::SecurityProtocol -band [Net.SecurityProtocolType]::Tls12) -eq 0) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$Repo = 'kiranscript/kman'
$Releases = if ($env:KMAN_RELEASES_URL) { $env:KMAN_RELEASES_URL.TrimEnd('/') } else { "https://github.com/$Repo/releases" }
$Issuer = 'https://token.actions.githubusercontent.com'
$AllowHttp = $Releases.StartsWith('http://', [System.StringComparison]::OrdinalIgnoreCase)

function Say {
    param([string]$Message)
    [Console]::Error.WriteLine("kman install: $Message")
}

function Die {
    param([string]$Message)
    Say "error: $Message"
    throw "kman install: error: $Message"
}

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    Die "unsupported OS; on Linux and macOS, use install.sh"
}

$archRaw = $env:KMAN_ARCH
if (-not $archRaw) {
    $osArch = $null
    try {
        $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    } catch {
        $osArch = $null
    }
    if ($osArch) {
        $archRaw = $osArch
    } elseif ($env:PROCESSOR_ARCHITEW6432) {
        $archRaw = $env:PROCESSOR_ARCHITEW6432
    } else {
        $archRaw = $env:PROCESSOR_ARCHITECTURE
    }
}

switch -Regex ($archRaw.ToLowerInvariant()) {
    '^(amd64|x64|x86_64)$' { $Arch = 'amd64' }
    '^(arm64|aarch64)$'    { $Arch = 'arm64' }
    default { Die "unsupported architecture $archRaw" }
}

function Assert-AllowedUri {
    param([Uri]$Uri)
    if ($AllowHttp) {
        if ($Uri.Scheme -ne 'http' -and $Uri.Scheme -ne 'https') {
            Die "refusing non-HTTP(S) URL $Uri"
        }
    } else {
        if ($Uri.Scheme -ne 'https') {
            Die "refusing non-HTTPS URL $Uri"
        }
    }
}

function Invoke-HttpRequest {
    param(
        [string]$Url,
        [string]$Method = 'GET',
        [string]$OutFile = ''
    )
    $current = [Uri]$Url
    for ($hop = 0; $hop -lt 10; $hop++) {
        Assert-AllowedUri $current
        $req = [System.Net.HttpWebRequest]::Create($current)
        $req.Method = $Method
        $req.AllowAutoRedirect = $false
        $req.UserAgent = 'kman-installer'
        $resp = $null
        try {
            $resp = [System.Net.HttpWebResponse]$req.GetResponse()
            $code = [int]$resp.StatusCode
            if ($code -ge 300 -and $code -lt 400) {
                $loc = $resp.Headers['Location']
                if (-not $loc) {
                    Die "redirect from $current without Location header"
                }
                $current = [Uri]::new($current, $loc)
                continue
            }
            if ($code -lt 200 -or $code -ge 300) {
                Die "unexpected HTTP $code from $current"
            }
            if ($OutFile) {
                $inStream = $resp.GetResponseStream()
                $fs = [System.IO.File]::Create($OutFile)
                try {
                    $inStream.CopyTo($fs)
                } finally {
                    $fs.Dispose()
                    $inStream.Dispose()
                }
            }
            return $current.AbsoluteUri
        } finally {
            if ($null -ne $resp) {
                $resp.Dispose()
            }
        }
    }
    Die "too many redirects starting at $Url"
}

function Invoke-Fetch {
    param(
        [string]$Tag,
        [string]$FileName,
        [string]$DestPath
    )
    $url = "$Releases/download/$Tag/$FileName"
    try {
        $null = Invoke-HttpRequest -Url $url -Method 'GET' -OutFile $DestPath
    } catch {
        Die "could not download $FileName for $Tag ($($_.Exception.Message))"
    }
}

function Invoke-Native {
    param(
        [string]$Exe,
        [string[]]$ArgList
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $Exe @ArgList | ForEach-Object { [Console]::Error.WriteLine($_) }
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Test-GhAttestation {
    param([string]$GhExe)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $GhExe attestation verify --help *> $null
        return ($LASTEXITCODE -eq 0)
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Add-PathEntry {
    param(
        [AllowEmptyString()]
        [AllowNull()]
        [string]$CurrentPath,
        [string]$Dir
    )
    $cleanDir = $Dir.Trim().TrimEnd('\', '/')
    $entries = @()
    $found = $false
    if ($CurrentPath) {
        foreach ($part in ($CurrentPath -split ';')) {
            $trimmed = $part.Trim()
            if (-not $trimmed) {
                continue
            }
            if ($trimmed.TrimEnd('\', '/').Equals($cleanDir, [System.StringComparison]::OrdinalIgnoreCase)) {
                $found = $true
            }
            $entries += $trimmed
        }
    }
    if ($found) {
        return @{ Changed = $false; Value = ($entries -join ';') }
    }
    $entries += $cleanDir
    return @{ Changed = $true; Value = ($entries -join ';') }
}

$Tag = $env:KMAN_VERSION
if (-not $Tag) {
    try {
        $effectiveUrl = Invoke-HttpRequest -Url "$Releases/latest" -Method 'HEAD'
    } catch {
        Die "could not find the latest release at $Releases/latest ($($_.Exception.Message))"
    }
    $effUri = [Uri]$effectiveUrl
    $Tag = ($effUri.AbsolutePath.TrimEnd('/') -split '/')[-1]
}
if ($Tag -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$') {
    Die "`"$Tag`" is not a release tag like v0.1.0"
}
$Version = $Tag.Substring(1)
$Identity = "https://github.com/$Repo/.github/workflows/release.yml@refs/tags/$Tag"

$Archive = "kman_${Version}_windows_${Arch}.zip"
$Bundle = "kman_${Version}.intoto.jsonl"

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("kman-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
    $ArchivePath = Join-Path $TmpDir $Archive
    $ChecksumsPath = Join-Path $TmpDir 'checksums.txt'

    Say "installing kman $Tag (windows/$Arch)"
    Invoke-Fetch -Tag $Tag -FileName $Archive -DestPath $ArchivePath
    Invoke-Fetch -Tag $Tag -FileName 'checksums.txt' -DestPath $ChecksumsPath

    # 1. The checksum, always.
    $WantHash = $null
    foreach ($line in (Get-Content -Path $ChecksumsPath)) {
        if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
            if ($Matches[2].Trim() -eq $Archive) {
                $WantHash = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $WantHash) {
        Die "checksums.txt lists no checksum for $Archive"
    }
    $GotHash = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($GotHash -ne $WantHash) {
        Die "checksum mismatch for ${Archive}: got $GotHash, want $WantHash"
    }
    Say "checksum OK"

    # 2. The signature, with the first verifier present. A failed check is final.
    $Verified = ''
    $CosignCmd = Get-Command cosign -ErrorAction SilentlyContinue
    $GhCmd = Get-Command gh -ErrorAction SilentlyContinue

    if ($CosignCmd) {
        $SigstorePath = Join-Path $TmpDir 'checksums.txt.sigstore.json'
        Invoke-Fetch -Tag $Tag -FileName 'checksums.txt.sigstore.json' -DestPath $SigstorePath
        $rc = Invoke-Native -Exe $CosignCmd.Source -ArgList @(
            'verify-blob', $ChecksumsPath,
            '--bundle', $SigstorePath,
            '--certificate-identity', $Identity,
            '--certificate-oidc-issuer', $Issuer
        )
        if ($rc -ne 0) {
            Die "cosign could not verify checksums.txt as signed by $Identity"
        }
        $Verified = 'cosign'
    } elseif ($GhCmd -and (Test-GhAttestation -GhExe $GhCmd.Source)) {
        $BundlePath = Join-Path $TmpDir $Bundle
        Invoke-Fetch -Tag $Tag -FileName $Bundle -DestPath $BundlePath
        $rc = Invoke-Native -Exe $GhCmd.Source -ArgList @(
            'attestation', 'verify', $ArchivePath,
            '--repo', $Repo,
            '--bundle', $BundlePath,
            '--cert-identity', $Identity,
            '--cert-oidc-issuer', $Issuer,
            '--deny-self-hosted-runners'
        )
        if ($rc -ne 0) {
            Die "gh could not verify $Archive as built by $Identity"
        }
        $Verified = 'gh'
    }

    if ($Verified) {
        Say "signature OK ($Verified, $Identity)"
    } elseif ($env:KMAN_REQUIRE_SIGNATURE -eq '1') {
        Die "KMAN_REQUIRE_SIGNATURE=1, but neither cosign nor gh (with 'gh attestation') is installed"
    } else {
        [Console]::Error.WriteLine(@"

  ##################################################################
  WARNING: the kman release signature was NOT verified.
  Neither cosign nor gh (2.49 or later, with 'gh attestation') is
  installed, so only the checksum was checked, and the checksum
  comes from the same release. Install cosign or gh and run this
  again, or set KMAN_REQUIRE_SIGNATURE=1 to refuse unverified installs.
  ##################################################################

"@)
    }

    # 3. Install.
    $ExtractDir = Join-Path $TmpDir 'extract'
    Expand-Archive -Path $ArchivePath -DestinationPath $ExtractDir -Force
    $SrcExe = Join-Path $ExtractDir 'kman.exe'
    if (-not (Test-Path -Path $SrcExe -PathType Leaf)) {
        Die "archive $Archive does not contain kman.exe"
    }

    $InstallDir = $env:KMAN_INSTALL_DIR
    if (-not $InstallDir) {
        if ($env:LOCALAPPDATA) {
            $InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\kman'
        } elseif ($env:USERPROFILE) {
            $InstallDir = Join-Path $env:USERPROFILE 'AppData\Local\Programs\kman'
        } else {
            Die "cannot determine install directory; set KMAN_INSTALL_DIR"
        }
    }
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    $DestExe = Join-Path $InstallDir 'kman.exe'
    Copy-Item -Path $SrcExe -Destination $DestExe -Force
    Unblock-File -Path $DestExe
    Say "installed $DestExe"

    $procPath = Add-PathEntry -CurrentPath $env:Path -Dir $InstallDir
    if ($procPath.Changed) {
        $env:Path = $procPath.Value
    }

    $skipPathModify = $NoModifyPath.IsPresent -or ($env:KMAN_NO_MODIFY_PATH -eq '1')
    if ($skipPathModify) {
        if ($procPath.Changed) {
            Say "$InstallDir is not on your PATH"
        }
    } elseif ($env:KMAN_PATH_FILE) {
        $existingPath = ''
        if (Test-Path -Path $env:KMAN_PATH_FILE -PathType Leaf) {
            $existingPath = ([System.IO.File]::ReadAllText($env:KMAN_PATH_FILE)).Trim("`r", "`n")
        }
        $userPath = Add-PathEntry -CurrentPath $existingPath -Dir $InstallDir
        if ($userPath.Changed) {
            [System.IO.File]::WriteAllText($env:KMAN_PATH_FILE, $userPath.Value, [System.Text.UTF8Encoding]::new($false))
            Say "added $InstallDir to user PATH"
        }
    } else {
        $existingPath = [Environment]::GetEnvironmentVariable('Path', [System.EnvironmentVariableTarget]::User)
        $userPath = Add-PathEntry -CurrentPath $existingPath -Dir $InstallDir
        if ($userPath.Changed) {
            [Environment]::SetEnvironmentVariable('Path', $userPath.Value, [System.EnvironmentVariableTarget]::User)
            Say "added $InstallDir to user PATH (open a new terminal if needed)"
        }
    }

    Say "run 'kman' to start"
} finally {
    Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
