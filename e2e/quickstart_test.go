package e2e_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// The quickstart, docs/quickstart.md, is run as written: the lines between its
// quickstart markers are the ones a new operator types (`curl ... install.sh | sh`,
// then `kman`). A shim curl serves install.sh and a release packed from the
// binary under test; running the installed `kman` auto-initializes the config,
// master key, and SQLite store, emits the one-time browser setup URL, completes
// onboarding in the browser API, adds an alert channel and upstream/key, and
// meters a proxy request end-to-end.
func TestTheQuickstartRunsAsWritten(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("the quickstart is for Linux and macOS; Windows has its own steps")
	}
	notInContainer(t)
	for _, tool := range []string{"curl", "sh", "tar", "gzip", "uname", "mktemp"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}

	lines := docSteps(t, "docs/quickstart.md", "quickstart")
	kmanAt := indexOf(lines, "kman")
	if kmanAt < 1 || kmanAt != len(lines)-1 {
		t.Fatalf("the quickstart must install and end with `kman`: %q", lines)
	}

	h := newHome(t)
	bin := filepath.Join(h.root, "bin")
	proxyPort, adminPort := freePort(t), freePort(t)
	h = h.with(
		"PATH="+quickstartPath(t, h.root, bin),
		"KMAN_INSTALL_DIR="+bin,
		fmt.Sprintf("KMAN_PROXY_LISTEN=127.0.0.1:%d", proxyPort),
		fmt.Sprintf("KMAN_ADMIN_LISTEN=127.0.0.1:%d", adminPort),
	)

	// Step 1: install.sh downloads and installs kman.
	before := runScript(t, h, "", lines[:kmanAt])
	if !strings.Contains(before.stderr, "installed "+filepath.Join(bin, "kman")) {
		t.Errorf("the install line did not say it installed into %s:\n%s", bin, before.stderr)
	}
	if !strings.Contains(before.stderr, "signature was NOT verified") {
		t.Errorf("with no cosign or gh the install line must warn that the signature was not checked:\n%s", before.stderr)
	}
	installedBin := filepath.Join(bin, "kman")
	if got, err := os.ReadFile(installedBin); err != nil {
		t.Fatalf("the install line left no binary: %v", err)
	} else if want, _ := os.ReadFile(kman); string(got) != string(want) {
		t.Error("the installed kman is not the release's binary")
	}

	// Step 2: run the installed `kman` launcher (--no-open in headless CI).
	cmd := exec.Command(installedBin, "--no-open")
	cmd.Dir, cmd.Env = h.root, h.env
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var errBuf bytes.Buffer
	var errMu sync.Mutex
	cmd.Stderr = &lockedBuffer{mu: &errMu, b: &errBuf}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}

	exited := make(chan struct{})
	var exitErr error
	setupRe := regexp.MustCompile(`http://kman\.localhost:` + fmt.Sprint(adminPort) + `/ui/setup/\S+`)
	setupURLCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdoutPipe)
		for sc.Scan() {
			if m := setupRe.FindString(sc.Text()); m != "" {
				select {
				case setupURLCh <- m:
				default:
				}
			}
		}
		exitErr = cmd.Wait()
		close(exited)
	}()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		<-exited
	})

	var setupURL string
	select {
	case setupURL = <-setupURLCh:
	case <-exited:
		errMu.Lock()
		es := errBuf.String()
		errMu.Unlock()
		t.Fatalf("installed kman exited early (%v):\n%s", exitErr, es)
	case <-time.After(30 * time.Second):
		errMu.Lock()
		es := errBuf.String()
		errMu.Unlock()
		t.Fatalf("installed kman did not print setup URL in 30 s:\n%s", es)
	}

	// Second `kman` invocation while running opens /ui/ without a bind conflict.
	cmd2 := exec.Command(installedBin, "--no-open")
	cmd2.Dir, cmd2.Env = h.root, h.env
	out2, err2 := cmd2.CombinedOutput()
	wantDash := fmt.Sprintf("http://kman.localhost:%d/ui/", adminPort)
	if err2 != nil || !strings.Contains(string(out2), wantDash) || strings.Contains(string(out2), "/ui/setup/") {
		t.Fatalf("second `kman --no-open` (%v):\n%s", err2, out2)
	}

	// Guided browser onboarding: set operator password via /ui/api/auth/setup/<tok>.
	u, err := url.Parse(setupURL)
	if err != nil {
		t.Fatal(err)
	}
	tok := strings.TrimPrefix(u.Path, "/ui/setup/")
	origin := fmt.Sprintf("http://kman.localhost:%d", adminPort)
	client := launcherHTTPClient(t, fmt.Sprint(adminPort))
	uiCompleteSetup(t, client, origin, tok, defaultTestOperatorPassword)

	// Verify authenticated session reaches the dashboard API and mint an admin token for programmatic checks.
	keysResp, err := client.Get(origin + "/ui/api/v1/keys")
	if err != nil {
		t.Fatalf("GET /ui/api/v1/keys: %v", err)
	}
	keysResp.Body.Close()
	if keysResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/v1/keys = %d, want 200", keysResp.StatusCode)
	}
	h.mintAdminTokenFromSession(t, client, origin, defaultTestOperatorPassword)
	s := &server{
		proxy: fmt.Sprintf("127.0.0.1:%d", proxyPort),
		admin: fmt.Sprintf("127.0.0.1:%d", adminPort),
	}
	api := h.adminClient(t, s)

	// Onboarding step 2 & 3: add OpenAI preset upstream and virtual key.
	api.mustAddUpstream(t, admin.AddUpstreamRequest{
		Preset:     "openai",
		Credential: &admin.NewCredential{Name: "openai", Secret: admin.Secret("sk-quickstart-not-a-real-credential")},
	})
	created := api.mustCreateKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"})
	secret := string(created.Secret)

	// Onboarding step 4: add Slack alert channel and test delivery.
	var heard atomic.Int32
	slack := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		heard.Add(1)
	}))
	t.Cleanup(slack.Close)
	if _, err := api.AddChannel(t.Context(), admin.AddChannelRequest{
		Name: "ops",
		Kind: "slack",
		URL:  admin.Secret(slack.URL + "/services/T000/B000/not-a-real-address"),
	}); err != nil {
		t.Fatalf("AddChannel: %v", err)
	}
	if res, err := api.TestChannel(t.Context(), admin.ChannelRef{Ref: "ops"}); err != nil || !res.OK || heard.Load() == 0 {
		t.Fatalf("TestChannel (res=%+v, heard=%d): %v", res, heard.Load(), err)
	}

	// Enforce route policy and kill switch.
	resp, body := sendThrough(t, s, "POST", "/v1/batches", strings.NewReader(`{}`), httpBearer(secret))
	wantError(t, resp, body, 403, "path_not_allowed")

	if _, err := api.UpdateKey(t.Context(), admin.KeyUpdate{
		ID:     created.Key.ID,
		Policy: json.RawMessage(`{"daily_cap_micro":5000000}`),
	}); err != nil {
		t.Fatalf("UpdateKey: %v", err)
	}
	if _, err := api.RevokeKey(t.Context(), admin.ContainKeyRequest{ID: created.Key.ID}); err != nil {
		t.Fatalf("RevokeKey: %v", err)
	}
	resp, body = sendThrough(t, s, "POST", "/v1/batches", strings.NewReader(`{}`), httpBearer(secret))
	wantError(t, resp, body, 401, "key_revoked")

	// Mock OpenAI-profile upstream verifies metering end-to-end.
	mock := newMock(t, "openai-chat")
	api.mustAddPlainUpstream(t, "mock", mock.host, mock.port, admin.UpstreamSettings{Profile: ptr("openai")})
	api.mustSetPriceOverride(t, admin.PriceOverrideSet{Upstream: "mock", Model: "gpt-4o-mini", InputMicro: ptr(int64(1_000_000)), OutputMicro: ptr(int64(2_000_000)), MaxOutput: ptr(int64(1000))})
	api.mustSetPriceOverride(t, admin.PriceOverrideSet{Upstream: "mock", Model: "gpt-4o-mini-2024-07-18", InputMicro: ptr(int64(1_000_000)), OutputMicro: ptr(int64(2_000_000)), MaxOutput: ptr(int64(1000))})
	mockCreated := api.mustCreateKey(t, admin.CreateKeyRequest{Name: "mock-app", Upstream: "mock"})
	resp, body = sendThrough(t, s, "POST", "/v1/chat/completions", strings.NewReader(chatRequest), httpBearer(string(mockCreated.Secret)))
	if resp.StatusCode != 200 || !strings.Contains(body, "Hello there") {
		t.Fatalf("the chat request through the quickstart's kman = %d:\n%s", resp.StatusCode, body)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		got, err := api.GetKey(t.Context(), admin.KeyRef{ID: mockCreated.Key.ID})
		if err != nil {
			t.Fatalf("GetKey: %v", err)
		}
		// 12 input tokens at 1 µ$ and 5 output at 2 µ$, from the transcript.
		if got.Spend.Today.CostMicro == 22 && got.Spend.Today.ReservedMicro == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the request was never metered at 22 µ$: %+v", got.Spend.Today)
		}
		time.Sleep(50 * time.Millisecond)
	}

	stopProcess(t, cmd, exited, &exitErr)
}

// docSteps is the sh lines of the doc at doc (from the repository root) between its <!-- name:begin --> and
// <!-- name:end --> markers, as scripts/doc-steps.sh prints them (CI's
// release-snapshot job reads the Docker and systemd guides the same way).
func docSteps(t *testing.T, doc, name string) []string {
	t.Helper()
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("sh is not installed")
	}
	out, err := exec.Command(sh, filepath.Join("..", "scripts", "doc-steps.sh"), filepath.Join("..", doc), name).Output()
	if err != nil {
		t.Fatalf("doc-steps %s %s: %v", doc, name, err)
	}
	var lines []string
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if strings.TrimSpace(l) != "" {
			lines = append(lines, l)
		}
	}
	return lines
}

func indexOf(lines []string, want string) int {
	for i, l := range lines {
		if strings.TrimSpace(l) == want {
			return i
		}
	}
	return -1
}

type scriptOutput struct{ stdout, stderr string }

// runScript runs lines as one sh script that stops at its first failure, with
// input on its standard input.
func runScript(t *testing.T, h *home, input string, lines []string) scriptOutput {
	t.Helper()
	cmd := exec.Command("sh", "-e", "-c", strings.Join(lines, "\n"))
	cmd.Dir, cmd.Env = h.root, h.env
	cmd.Stdin = strings.NewReader(input)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	timer := time.AfterFunc(60*time.Second, func() { cmd.Process.Kill() })
	defer timer.Stop()
	if err := cmd.Run(); err != nil {
		t.Fatalf("the quickstart lines %q failed: %v\nstdout:\n%s\nstderr:\n%s", lines, err, out.String(), errb.String())
	}
	return scriptOutput{out.String(), errb.String()}
}

func httpBearer(secret string) map[string][]string {
	return map[string][]string{"Authorization": {"Bearer " + secret}}
}

var (
	freePortMu   sync.Mutex
	nextTestPort = 22000 + (os.Getpid()%2000)*4
	usedTestPort = map[int]bool{}
)

func freePort(t *testing.T) int {
	t.Helper()
	freePortMu.Lock()
	defer freePortMu.Unlock()
	for tried := 0; tried < 8000; tried++ {
		p := nextTestPort
		nextTestPort++
		if nextTestPort >= 30000 {
			nextTestPort = 22000
		}
		if usedTestPort[p] {
			continue
		}
		l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err != nil {
			continue
		}
		l.Close()
		usedTestPort[p] = true
		t.Cleanup(func() {
			freePortMu.Lock()
			delete(usedTestPort, p)
			freePortMu.Unlock()
		})
		return p
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// quickstartPath builds the PATH the quickstart's lines run under: a shim curl
// first, the system tools install.sh and the lines need (and no cosign or gh,
// which would try to verify the fake release), and the install directory.
func quickstartPath(t *testing.T, root, bin string) string {
	t.Helper()
	shims, tools, releaseDir := filepath.Join(root, "shims"), filepath.Join(root, "tools"), filepath.Join(root, "release")
	for _, d := range []string{shims, tools, releaseDir, bin} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	installSh, err := filepath.Abs(filepath.Join("..", "install.sh"))
	if err != nil {
		t.Fatal(err)
	}
	r := newRelease(t, "v0.1.0")
	for name, data := range r.files {
		if err := os.WriteFile(filepath.Join(releaseDir, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	shim := fmt.Sprintf(`#!/bin/sh
# The quickstart test's curl: answers the GitHub URLs the quickstart uses from
# disk, and refuses every other.
out=; url=
while [ $# -gt 0 ]; do
	case $1 in
	-o) out=$2; shift ;;
	--proto | --proto-redir | -w) shift ;;
	-*) ;;
	*) url=$1 ;;
	esac
	shift
done
case $url in
https://raw.githubusercontent.com/kiranscript/kman/main/install.sh) cat %q ;;
https://github.com/kiranscript/kman/releases/latest) printf '%%s' https://github.com/kiranscript/kman/releases/tag/v0.1.0 ;;
https://github.com/kiranscript/kman/releases/download/v0.1.0/*) cp %q/"${url##*/}" "$out" ;;
*) echo "curl: the quickstart test has no network for $url" >&2; exit 22 ;;
esac
`, installSh, releaseDir)
	if err := os.WriteFile(filepath.Join(shims, "curl"), []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, tool := range []string{
		"sh", "tar", "gzip", "sha256sum", "shasum", "uname", "mktemp", "rm", "mkdir", "chmod", "mv", "cp",
		"awk", "grep", "sed", "cat", "head", "tail", "tr", "id", "dirname", "basename", "wc", "cut", "printf", "env",
	} {
		if p, err := exec.LookPath(tool); err == nil {
			if err := os.Symlink(p, filepath.Join(tools, tool)); err != nil {
				t.Fatal(err)
			}
		}
	}
	return strings.Join([]string{shims, tools, bin}, string(os.PathListSeparator))
}
