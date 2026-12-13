package e2e_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	psExeOnce sync.Once
	psExePath string

	winBinsOnce sync.Once
	winKmanExe  string
	winStubExe  string
	winBinsErr  error

	// WSL interop (UtilAcceptVsock) can time out when many powershell.exe
	// processes spawn simultaneously; serialize interop calls on Linux.
	wslInteropSem = make(chan struct{}, 1)
)

const stubVerifierSrc = `package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func main() {
	name := strings.TrimSuffix(strings.ToLower(filepath.Base(os.Args[0])), ".exe")
	if logPath := os.Getenv("KMAN_STUB_LOG"); logPath != "" {
		line := name
		if len(os.Args) > 1 {
			line += " " + strings.Join(os.Args[1:], " ")
		}
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err == nil {
			_, _ = fmt.Fprintln(f, line)
			_ = f.Close()
		}
	}
	if name == "gh" && strings.Contains(strings.Join(os.Args[1:], " "), "--help") {
		if os.Getenv("KMAN_STUB_GH_ATTESTATION") == "1" {
			os.Exit(0)
		}
		os.Exit(1)
	}
	code, _ := strconv.Atoi(os.Getenv("KMAN_STUB_" + strings.ToUpper(name) + "_CODE"))
	if code != 0 {
		fmt.Fprintf(os.Stderr, "%s stub failed\n", name)
		os.Exit(code)
	}
	fmt.Fprintln(os.Stderr, "Verified OK")
}
`

func findWindowsPowerShell(t *testing.T) string {
	t.Helper()
	psExeOnce.Do(func() {
		var candidates []string
		switch runtime.GOOS {
		case "windows":
			if p, err := exec.LookPath("powershell.exe"); err == nil {
				candidates = append(candidates, p)
			}
			if p, err := exec.LookPath("pwsh.exe"); err == nil {
				candidates = append(candidates, p)
			}
		case "linux":
			const wslPS = "/mnt/c/windows/System32/WindowsPowerShell/v1.0/powershell.exe"
			if _, err := os.Stat(wslPS); err == nil {
				candidates = append(candidates, wslPS)
			}
		}
		for _, c := range candidates {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			cmd := exec.CommandContext(ctx, c, "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", "Write-Output ok")
			out, err := cmd.Output()
			cancel()
			if err == nil && strings.Contains(string(out), "ok") {
				psExePath = c
				return
			}
		}
	})
	if psExePath == "" {
		t.Skip("Windows PowerShell is not available on this host")
	}
	return psExePath
}

func buildWindowsTestBins(t *testing.T) (kmanExe, stubExe string) {
	t.Helper()
	winBinsOnce.Do(func() {
		dir := filepath.Join(filepath.Dir(kman), "ps1-bins")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			winBinsErr = err
			return
		}
		arch := "amd64"
		if runtime.GOOS == "windows" {
			arch = runtime.GOARCH
			winKmanExe = kman
		} else {
			winKmanExe = filepath.Join(dir, "kman.exe")
			buildKman := exec.Command("go", "build", "-trimpath", "-o", winKmanExe, "./cmd/kman")
			buildKman.Dir = ".."
			buildKman.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=windows", "GOARCH="+arch)
			if out, err := buildKman.CombinedOutput(); err != nil {
				winBinsErr = fmt.Errorf("build windows kman.exe: %w\n%s", err, out)
				return
			}
		}

		stubDir := filepath.Join(dir, "stubsrc")
		if err := os.MkdirAll(stubDir, 0o755); err != nil {
			winBinsErr = err
			return
		}
		if err := os.WriteFile(filepath.Join(stubDir, "go.mod"), []byte("module stub\n\ngo 1.24\n"), 0o644); err != nil {
			winBinsErr = err
			return
		}
		if err := os.WriteFile(filepath.Join(stubDir, "main.go"), []byte(stubVerifierSrc), 0o644); err != nil {
			winBinsErr = err
			return
		}
		winStubExe = filepath.Join(dir, "verifier.exe")
		buildStub := exec.Command("go", "build", "-o", winStubExe, ".")
		buildStub.Dir = stubDir
		buildStub.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=windows", "GOARCH="+arch)
		if out, err := buildStub.CombinedOutput(); err != nil {
			winBinsErr = fmt.Errorf("build stub verifier.exe: %w\n%s", err, out)
			return
		}
	})
	if winBinsErr != nil {
		t.Fatal(winBinsErr)
	}
	return winKmanExe, winStubExe
}

func toWindowsPath(t *testing.T, p string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		abs, err := filepath.Abs(p)
		if err != nil {
			t.Fatal(err)
		}
		return abs
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("wslpath", "-w", abs).Output()
	if err != nil {
		t.Fatalf("wslpath -w %s: %v", abs, err)
	}
	return strings.TrimSpace(string(out))
}

func zipBytes(t *testing.T, binPath string) []byte {
	t.Helper()
	bin, err := os.ReadFile(binPath)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("kman.exe")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(bin); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func newWindowsRelease(t *testing.T, tag, arch string) *release {
	t.Helper()
	kmanExe, _ := buildWindowsTestBins(t)
	version := strings.TrimPrefix(tag, "v")
	archive := fmt.Sprintf("kman_%s_windows_%s.zip", version, arch)
	data := zipBytes(t, kmanExe)
	sum := sha256.Sum256(data)
	return &release{
		tag:     tag,
		archive: archive,
		files: map[string][]byte{
			archive:                             data,
			"checksums.txt":                     []byte(hex.EncodeToString(sum[:]) + "  " + archive + "\n"),
			"checksums.txt.sigstore.json":       []byte(`{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}`),
			"kman_" + version + ".intoto.jsonl": []byte(`{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}` + "\n"),
		},
		latestTag: tag,
	}
}

type psInstaller struct {
	t            *testing.T
	psExe        string
	rootDir      string
	localAppData string
	userProfile  string
	bin          string
	sandboxPath  string
	logFile      string
	pathFile     string
	extraEnv     map[string]string
}

func newPSInstaller(t *testing.T, verifiers ...verifier) *psInstaller {
	t.Helper()
	psExe := findWindowsPowerShell(t)
	_, stubExe := buildWindowsTestBins(t)

	dir := t.TempDir()
	in := &psInstaller{
		t:            t,
		psExe:        psExe,
		rootDir:      dir,
		localAppData: filepath.Join(dir, "localappdata"),
		userProfile:  filepath.Join(dir, "profile"),
		bin:          filepath.Join(dir, "bin"),
		sandboxPath:  filepath.Join(dir, "path"),
		logFile:      filepath.Join(dir, "verifier.log"),
		pathFile:     filepath.Join(dir, "user_path.txt"),
		extraEnv:     map[string]string{},
	}
	for _, d := range []string{in.localAppData, in.userProfile, in.sandboxPath} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	stubBytes, err := os.ReadFile(stubExe)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range verifiers {
		if err := os.WriteFile(filepath.Join(in.sandboxPath, v.name+".exe"), stubBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		in.extraEnv["KMAN_STUB_"+strings.ToUpper(v.name)+"_CODE"] = strconv.Itoa(v.code)
		if v.name == "gh" && v.attestation {
			in.extraEnv["KMAN_STUB_GH_ATTESTATION"] = "1"
		}
	}
	return in
}

func (in *psInstaller) run(url string, overrides map[string]string) (stdout, stderr string, err error) {
	in.t.Helper()
	return in.exec(url, overrides, false)
}

func (in *psInstaller) exec(url string, overrides map[string]string, viaIEX bool) (stdout, stderr string, err error) {
	in.t.Helper()
	scriptPath, err := filepath.Abs(filepath.Join("..", "install.ps1"))
	if err != nil {
		in.t.Fatal(err)
	}
	if _, err := os.Stat(scriptPath); err != nil {
		return "", "", err
	}

	vars := map[string]string{
		"KMAN_RELEASES_URL":     url,
		"KMAN_INSTALL_DIR":      toWindowsPath(in.t, in.bin),
		"KMAN_NO_MODIFY_PATH":   "1",
		"KMAN_ARCH":             "amd64",
		"LOCALAPPDATA":          toWindowsPath(in.t, in.localAppData),
		"USERPROFILE":           toWindowsPath(in.t, in.userProfile),
		"KMAN_STUB_LOG":         toWindowsPath(in.t, in.logFile),
		"KMAN_TEST_SANDBOX_DIR": toWindowsPath(in.t, in.sandboxPath),
		"KMAN_TEST_SCRIPT":      toWindowsPath(in.t, scriptPath),
	}
	for k, v := range in.extraEnv {
		vars[k] = v
	}
	for k, v := range overrides {
		if v == "" {
			delete(vars, k)
		} else {
			vars[k] = v
		}
	}

	invokeLine := "& $env:KMAN_TEST_SCRIPT"
	if viaIEX {
		invokeLine = "Invoke-Expression ([System.IO.File]::ReadAllText($env:KMAN_TEST_SCRIPT))"
	}
	wrapper := fmt.Sprintf(`$ErrorActionPreference = 'Stop'
$env:Path = "$env:KMAN_TEST_SANDBOX_DIR;$env:SystemRoot\System32;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
try {
    %s
} catch {
    [Console]::Error.WriteLine($_)
    exit 1
}`, invokeLine)

	if runtime.GOOS != "windows" {
		wslInteropSem <- struct{}{}
		defer func() { <-wslInteropSem }()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, in.psExe, "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-Command", wrapper)

	var envList []string
	baseEnv := map[string]string{}
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			baseEnv[k] = v
		}
	}
	var wslNames []string
	for k, v := range vars {
		baseEnv[k] = v
		wslNames = append(wslNames, k)
	}
	if prev := baseEnv["WSLENV"]; prev != "" {
		wslNames = append([]string{prev}, wslNames...)
	}
	baseEnv["WSLENV"] = strings.Join(wslNames, ":")
	for k, v := range baseEnv {
		envList = append(envList, k+"="+v)
	}
	cmd.Env = envList

	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err = cmd.Run()
	return out.String(), errb.String(), err
}

func (in *psInstaller) log() string {
	b, err := os.ReadFile(in.logFile)
	if err != nil && !os.IsNotExist(err) {
		in.t.Fatal(err)
	}
	return string(b)
}

func (in *psInstaller) installedAt(dir string) bool {
	in.t.Helper()
	exe := filepath.Join(dir, "kman.exe")
	if _, err := os.Stat(exe); err != nil {
		return false
	}
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.Command(exe, "version")
	} else {
		winExe := toWindowsPath(in.t, exe)
		wslInteropSem <- struct{}{}
		defer func() { <-wslInteropSem }()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd = exec.CommandContext(ctx, in.psExe, "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", "& '"+strings.ReplaceAll(winExe, "'", "''")+"' version")
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		in.t.Logf("run %s version: %v\n%s", exe, err, out)
		return false
	}
	return strings.HasPrefix(string(out), "kman ")
}

func (in *psInstaller) installed() bool {
	return in.installedAt(in.bin)
}

func TestInstallPs1VerifiesTheChecksumsSignatureWithCosignAgainstTheTagIdentity(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t, verifier{name: "cosign"}, verifier{name: "gh", attestation: true})
	_, stderr, err := in.run(r.serve(t), nil)
	if err != nil {
		t.Fatalf("install.ps1: %v\n%s", err, stderr)
	}
	if !in.installed() {
		t.Fatal("kman.exe was not installed")
	}
	log := in.log()
	for _, want := range []string{
		"cosign verify-blob",
		"--bundle ",
		"checksums.txt.sigstore.json",
		"--certificate-identity " + identityPrefix + "v0.1.0 ",
		"--certificate-oidc-issuer " + issuer,
	} {
		if !strings.Contains(log, want) {
			t.Errorf("cosign was not called with %q:\n%s", want, log)
		}
	}
	if strings.Contains(log, "gh attestation verify ") {
		t.Errorf("gh verified too; one verifier is enough:\n%s", log)
	}
	if strings.Contains(stderr, "WARNING") {
		t.Errorf("a verified install warned:\n%s", stderr)
	}
	if !strings.Contains(stderr, "kman") {
		t.Errorf("stderr lacks launch prompt:\n%s", stderr)
	}
}

func TestInstallPs1VerifiesTheArchiveAttestationWithGhWhenCosignIsAbsent(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.2.0-rc.1", "amd64")
	in := newPSInstaller(t, verifier{name: "gh", attestation: true})
	_, stderr, err := in.run(r.serve(t), map[string]string{"KMAN_VERSION": "v0.2.0-rc.1"})
	if err != nil {
		t.Fatalf("install.ps1: %v\n%s", err, stderr)
	}
	if !in.installed() {
		t.Fatal("kman.exe was not installed")
	}
	log := in.log()
	for _, want := range []string{
		"gh attestation verify ",
		r.archive,
		"--repo kiranscript/kman",
		"--bundle ",
		"kman_0.2.0-rc.1.intoto.jsonl",
		"--cert-identity " + identityPrefix + "v0.2.0-rc.1 ",
		"--cert-oidc-issuer " + issuer,
		"--deny-self-hosted-runners",
	} {
		if !strings.Contains(log, want) {
			t.Errorf("gh was not called with %q:\n%s", want, log)
		}
	}
	if strings.Contains(stderr, "WARNING") {
		t.Errorf("a verified install warned:\n%s", stderr)
	}
}

func TestInstallPs1RefusesAnArchiveWhoseChecksumDiffers(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	r.files[r.archive] = append(r.files[r.archive], 0)
	in := newPSInstaller(t, verifier{name: "cosign"})
	_, stderr, err := in.run(r.serve(t), nil)
	if err == nil {
		t.Fatalf("install.ps1 accepted a tampered archive:\n%s", stderr)
	}
	if in.installed() {
		t.Error("a tampered archive was installed")
	}
	if !strings.Contains(stderr, "checksum") {
		t.Errorf("stderr does not explain the checksum failure:\n%s", stderr)
	}
}

func TestInstallPs1RefusesAnArchiveMissingFromChecksums(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	r.files["checksums.txt"] = []byte(strings.Repeat("0", 64) + "  kman_0.1.0_plan9_amd64.zip\n")
	in := newPSInstaller(t, verifier{name: "cosign"})
	if _, stderr, err := in.run(r.serve(t), nil); err == nil {
		t.Fatalf("install.ps1 accepted an archive with no checksum:\n%s", stderr)
	}
	if in.installed() {
		t.Error("an archive with no checksum was installed")
	}
}

func TestInstallPs1RefusesWhenTheSignatureDoesNotVerify(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t, verifier{name: "cosign", code: 1}, verifier{name: "gh", attestation: true})
	_, stderr, err := in.run(r.serve(t), nil)
	if err == nil {
		t.Fatalf("install.ps1 accepted a bad signature:\n%s", stderr)
	}
	if in.installed() {
		t.Error("kman.exe was installed with a bad signature")
	}
	if strings.Contains(in.log(), "gh attestation verify ") {
		t.Error("a failed cosign check fell through to gh")
	}
}

func TestInstallPs1WarnsLoudlyWithoutAVerifier(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t, verifier{name: "gh", attestation: false})
	_, stderr, err := in.run(r.serve(t), nil)
	if err != nil {
		t.Fatalf("install.ps1: %v\n%s", err, stderr)
	}
	if !in.installed() {
		t.Fatal("kman.exe was not installed")
	}
	for _, want := range []string{"WARNING", "NOT verified", "KMAN_REQUIRE_SIGNATURE=1"} {
		if !strings.Contains(stderr, want) {
			t.Errorf("stderr lacks %q:\n%s", want, stderr)
		}
	}
}

func TestInstallPs1FailsClosedWithoutAVerifierWhenASignatureIsRequired(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t)
	_, stderr, err := in.run(r.serve(t), map[string]string{"KMAN_REQUIRE_SIGNATURE": "1"})
	if err == nil {
		t.Fatalf("install.ps1 installed without a verifier although one was required:\n%s", stderr)
	}
	if in.installed() {
		t.Error("kman.exe was installed unverified")
	}
}

func TestInstallPs1RefusesATagThatIsNotAVersion(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t, verifier{name: "cosign"})
	if _, stderr, err := in.run(r.serve(t), map[string]string{"KMAN_VERSION": "main"}); err == nil {
		t.Fatalf("install.ps1 accepted KMAN_VERSION=main:\n%s", stderr)
	}
}

func TestInstallPs1SupportsArchOverrideAndArm64(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.4.0", "arm64")
	in := newPSInstaller(t, verifier{name: "cosign"})
	_, stderr, err := in.run(r.serve(t), map[string]string{
		"KMAN_VERSION": "v0.4.0",
		"KMAN_ARCH":    "arm64",
	})
	if err != nil {
		t.Fatalf("install.ps1 arm64: %v\n%s", err, stderr)
	}
	if _, err := os.Stat(filepath.Join(in.bin, "kman.exe")); err != nil {
		t.Fatalf("arm64 kman.exe was not extracted: %v", err)
	}
	if !strings.Contains(stderr, "windows/arm64") {
		t.Errorf("stderr did not log windows/arm64:\n%s", stderr)
	}
}

func TestInstallPs1DefaultsInstallDirToLocalAppDataPrograms(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t, verifier{name: "cosign"})
	_, stderr, err := in.run(r.serve(t), map[string]string{
		"KMAN_INSTALL_DIR": "",
	})
	if err != nil {
		t.Fatalf("install.ps1: %v\n%s", err, stderr)
	}
	defaultDir := filepath.Join(in.localAppData, "Programs", "kman")
	if !in.installedAt(defaultDir) {
		t.Fatalf("kman.exe was not installed at default dir %s", defaultDir)
	}
}

func TestInstallPs1UpdatesUserPathIdempotently(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t, verifier{name: "cosign"})
	if err := os.WriteFile(in.pathFile, []byte(`C:\Windows\System32;C:\Tools`), 0o644); err != nil {
		t.Fatal(err)
	}
	winBin := toWindowsPath(t, in.bin)
	winPathFile := toWindowsPath(t, in.pathFile)
	url := r.serve(t)

	_, stderr, err := in.run(url, map[string]string{
		"KMAN_NO_MODIFY_PATH": "",
		"KMAN_PATH_FILE":      winPathFile,
	})
	if err != nil {
		t.Fatalf("first install.ps1: %v\n%s", err, stderr)
	}
	got1, err := os.ReadFile(in.pathFile)
	if err != nil {
		t.Fatal(err)
	}
	want := `C:\Windows\System32;C:\Tools;` + winBin
	if strings.TrimSpace(string(got1)) != want {
		t.Fatalf("user PATH after first install = %q, want %q", strings.TrimSpace(string(got1)), want)
	}

	// Second install with trailing backslash must not duplicate the entry.
	_, stderr, err = in.run(url, map[string]string{
		"KMAN_NO_MODIFY_PATH": "",
		"KMAN_PATH_FILE":      winPathFile,
		"KMAN_INSTALL_DIR":    winBin + `\`,
	})
	if err != nil {
		t.Fatalf("second install.ps1: %v\n%s", err, stderr)
	}
	got2, err := os.ReadFile(in.pathFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(got2)) != want {
		t.Fatalf("user PATH after second install = %q, want idempotent %q", strings.TrimSpace(string(got2)), want)
	}
}

func TestInstallPs1PinsExactWorkflowIdentityAndHardening(t *testing.T) {
	t.Parallel()
	b, err := os.ReadFile(filepath.Join("..", "install.ps1"))
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	for _, want := range []string{
		"https://github.com/$Repo/.github/workflows/release.yml@refs/tags/$Tag",
		"https://token.actions.githubusercontent.com",
		"Get-FileHash",
		"Unblock-File",
		"KMAN_REQUIRE_SIGNATURE",
		"KMAN_NO_MODIFY_PATH",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("install.ps1 lacks %q", want)
		}
	}
	if strings.Contains(s, "identity-regexp") || strings.Contains(s, "identity-regex") {
		t.Error("install.ps1 must pin exact tag identity, not a regex")
	}
}

func TestInstallPs1WorksWhenEvaluatedViaInvokeExpression(t *testing.T) {
	t.Parallel()
	r := newWindowsRelease(t, "v0.1.0", "amd64")
	in := newPSInstaller(t, verifier{name: "cosign"})
	_, stderr, err := in.exec(r.serve(t), nil, true)
	if err != nil {
		t.Fatalf("Invoke-Expression install.ps1: %v\n%s", err, stderr)
	}
	if !in.installed() {
		t.Fatal("kman.exe was not installed via Invoke-Expression")
	}
}
