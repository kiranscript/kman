package e2e_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

// demo is a running kman demo.
type demo struct {
	cmd    *exec.Cmd
	dir    string   // the throwaway install
	link   *url.URL // the sign-in link
	exited chan error
	mu     sync.Mutex
	out    strings.Builder
}

var demoDir = regexp.MustCompile(`a throwaway install in (\S+),`)

// startDemo runs kman demo in h and reads its sign-in link.
func startDemo(t *testing.T, h *home, args ...string) *demo {
	t.Helper()
	d := &demo{exited: make(chan error, 1)}
	d.cmd = h.command(append([]string{"demo", "--print-link"}, args...)...)
	stdout, err := d.cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := d.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.cmd.Process.Kill() }) // a run that ended already ignores it
	links := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			line := sc.Text()
			d.mu.Lock()
			d.out.WriteString(line + "\n")
			d.mu.Unlock()
			if m := demoDir.FindStringSubmatch(line); m != nil {
				d.dir = m[1]
			}
			if strings.Contains(line, "kman.localhost") && strings.Contains(line, "/ui/") && !strings.Contains(line, "/ui/login/") {
				links <- strings.TrimSpace(line)
			}
		}
		d.exited <- d.cmd.Wait()
	}()
	select {
	case line := <-links:
		if d.link, err = url.Parse(line); err != nil {
			t.Fatal(err)
		}
	case err := <-d.exited:
		t.Fatalf("kman demo ended before it printed a link: %v\n%s", err, d.output())
	case <-time.After(60 * time.Second):
		t.Fatalf("kman demo printed no link in 60 s:\n%s", d.output())
	}
	if d.dir == "" {
		t.Fatalf("kman demo did not say where its install is:\n%s", d.output())
	}
	return d
}

func (d *demo) output() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.out.String()
}

// interrupt stops the demo as Ctrl+C does and waits for it to end.
func (d *demo) interrupt(t *testing.T) error {
	t.Helper()
	sig := os.Signal(syscall.SIGINT)
	if runtime.GOOS == "windows" {
		// Windows sends no interrupt to a process; the stop is killing it, and
		// its directory stays. The tests that show the directory go run on Linux.
		sig = os.Kill
	}
	if err := d.cmd.Process.Signal(sig); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-d.exited:
		if runtime.GOOS == "windows" {
			return nil // a killed process exits with status 1
		}
		return err
	case <-time.After(30 * time.Second):
		t.Fatal("kman demo did not stop in 30 s")
		return nil
	}
}

// kman demo against an install refuses, and leaves it as it was.
func TestDemoRefusesARealConfig(t *testing.T) {
	notInContainer(t)
	h := installed(t)
	before, err := os.ReadFile(filepath.Join(h.configDir(), "kman.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	_, stderr, code := h.run(t, "demo", "--config-dir", h.configDir())
	if code != 1 || !strings.Contains(stderr, "never runs against one") {
		t.Errorf("kman demo --config-dir <an install> exited %d:\n%s", code, stderr)
	}
	after, _ := os.ReadFile(filepath.Join(h.configDir(), "kman.yaml"))
	if string(before) != string(after) {
		t.Error("kman demo changed the install it refused")
	}
}

// The demo runs on a machine that has an install, and never reaches it: not by the
// default directory, and not by what the shell says of one.
func TestDemoRunsBesideAnInstallAndNeverTouchesIt(t *testing.T) {
	notInContainer(t)
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	before := h.dirContents(t, h.configDir(), h.dataDir())
	real := h.with("KMAN_ADMIN_URL=http://"+s.admin, "KMAN_ADMIN_TOKEN="+h.savedToken(t), "KMAN_PROXY_LISTEN=127.0.0.1:1")
	d := startDemo(t, real)
	if strings.Contains(d.output(), "http://"+s.admin) {
		t.Error("the demo talked of the real install")
	}
	demoHTTPTestAuthAndIncidents(t, d.link)
	// A command for the demo reaches the demo, though the shell names the real install.
	out, errs, code := real.run(t, "incidents", "--json", "--config-dir", d.dir)
	if code != 0 || !strings.Contains(errs, "DEMO") {
		t.Fatalf("kman incidents --config-dir <the demo> exited %d:\n%s%s", code, out, errs)
	}
	var list struct {
		Incidents []struct{ KeyName string } `json:"incidents"`
	}
	if err := json.Unmarshal([]byte(out), &list); err != nil || len(list.Incidents) != 3 {
		t.Errorf("the demo's incidents: %v %s", err, out)
	}
	if realIncidents, _ := h.mustRun(t, "incidents", "--json"); strings.Contains(realIncidents, "decoy-env") {
		t.Error("the demo's incidents are in the real install")
	}
	if err := d.interrupt(t); err != nil {
		t.Errorf("kman demo ended with %v", err)
	}
	if got := h.dirContents(t, h.configDir(), h.dataDir()); got != before {
		t.Errorf("the demo changed the real install:\nbefore %s\nafter %s", before, got)
	}
	stopServer(t, s)
}

// dirContents names the files of dirs with their sizes' hashes: what changes when
// something is written. The database of a running server changes by itself, so
// only the config directory and the file names of the data directory count.
func (h *home) dirContents(t *testing.T, config, data string) string {
	t.Helper()
	var b strings.Builder
	for _, root := range []string{config, data} {
		filepath.WalkDir(root, func(path string, e os.DirEntry, err error) error {
			if err != nil || e.IsDir() {
				return nil
			}
			rel, _ := filepath.Rel(root, path)
			if root == config {
				raw, _ := os.ReadFile(path)
				b.WriteString(rel + "=" + string(raw) + "\n")
			} else {
				b.WriteString(rel + "\n")
			}
			return nil
		})
	}
	return b.String()
}

func demoHTTPClient(t *testing.T, link *url.URL) (*http.Client, string) {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	dialAddr := net.JoinHostPort("127.0.0.1", link.Port())
	client := &http.Client{
		Jar: jar,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: func(dctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(dctx, network, dialAddr)
			},
		},
	}
	return client, link.Scheme + "://" + link.Host
}

func demoHTTPTestAuthAndIncidents(t *testing.T, link *url.URL) {
	t.Helper()
	client, origin := demoHTTPClient(t, link)
	resp, err := client.Get(origin + "/ui/api/auth/status")
	if err != nil {
		t.Fatalf("GET demo auth status: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET demo auth status = %d: %s", resp.StatusCode, raw)
	}
	var st struct {
		Demo          bool `json:"demo"`
		NeedsSetup    bool `json:"needs_setup"`
		Authenticated bool `json:"authenticated"`
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("decode demo auth status: %v (%s)", err, raw)
	}
	if !st.Demo || st.NeedsSetup || st.Authenticated {
		t.Fatalf("unexpected demo auth status = %+v (want demo=true needs_setup=false authenticated=false)", st)
	}
	loginResp, err := client.Post(origin+"/ui/api/auth/demo", "application/json", nil)
	if err != nil {
		t.Fatalf("POST demo auth: %v", err)
	}
	loginRaw, _ := io.ReadAll(loginResp.Body)
	loginResp.Body.Close()
	if loginResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /ui/api/auth/demo = %d: %s", loginResp.StatusCode, loginRaw)
	}
	incResp, err := client.Get(origin + "/ui/api/v1/incidents?open=true")
	if err != nil {
		t.Fatalf("GET demo incidents: %v", err)
	}
	incRaw, _ := io.ReadAll(incResp.Body)
	incResp.Body.Close()
	if incResp.StatusCode != http.StatusOK {
		t.Fatalf("GET demo /ui/api/v1/incidents = %d: %s", incResp.StatusCode, incRaw)
	}
}

// From the demo's link, the React SPA logs straight into demo mode, shows the
// demo banner and the decoy incident, and lets the operator resolve it before
// stopping cleanly with nothing left behind.
func TestDashboardBrowserDemoLeakIsAnswered(t *testing.T) {
	browserOrSkip(t)
	if runtime.GOOS != "linux" {
		t.Skip("the demo is stopped by an interrupt")
	}
	h := newHome(t)
	d := startDemo(t, h)
	if _, err := os.Stat(d.dir); err != nil {
		t.Fatal(err)
	}

	client, origin := demoHTTPClient(t, d.link)
	probeResp, err := client.Get(origin + "/ui/")
	if err != nil {
		t.Fatalf("GET %s/ui/: %v", origin, err)
	}
	probeBody, _ := io.ReadAll(probeResp.Body)
	probeResp.Body.Close()
	if probeResp.StatusCode == http.StatusServiceUnavailable && strings.Contains(string(probeBody), "Dashboard assets are not built") {
		_ = d.interrupt(t)
		t.Skip("React SPA assets are not built in this binary; full browser demo is verified by web/e2e/demo.spec.ts")
	}

	ctx := dashboardBrowserFor(t, 90*time.Second)
	browserRun(t, ctx,
		chromedp.Navigate(d.link.String()),
		chromedp.WaitVisible(chromedp.CSS(`[data-testid="demo-banner"]`)),
		chromedp.WaitVisible(chromedp.CSS(`[data-testid="overview-open-incidents"]`)),
	)
	if banner := browserResult(t, ctx, chromedp.Text(chromedp.CSS(`[data-testid="demo-banner"]`))); !strings.Contains(banner, "DEMO") {
		t.Errorf("the banner says %q", banner)
	}
	screenshot(t, ctx, "demo-first-screen")

	// Open the decoy-env incident directly and answer it: acknowledge, then resolve.
	if !browserResult(t, ctx, chromedp.Evaluate[bool](`(() => { const a = [...document.querySelectorAll('[data-testid="overview-open-incidents"] a')].find(el => el.textContent.includes('decoy-env')); if (!a) return false; a.click(); return true; })()`)) {
		t.Fatal("decoy-env link not found in overview open incidents")
	}
	browserRun(t, ctx,
		chromedp.WaitVisible(chromedp.CSS(`[data-testid="incident-action-acknowledge"]`)),
		chromedp.Click(chromedp.CSS(`[data-testid="incident-action-acknowledge"]`)),
		chromedp.WaitVisible(chromedp.CSS(`[data-testid="confirm-acknowledge-dialog"] button[type="submit"]:not([disabled])`)),
		chromedp.Click(chromedp.CSS(`[data-testid="confirm-acknowledge-dialog"] button[type="submit"]`)),
		chromedp.WaitNotPresent(chromedp.CSS(`[data-testid="confirm-acknowledge-dialog"]`)),
		chromedp.WaitVisible(chromedp.CSS(`[data-testid="incident-action-resolve"]`)),
		chromedp.Click(chromedp.CSS(`[data-testid="incident-action-resolve"]`)),
		chromedp.WaitVisible(chromedp.CSS(`[data-testid="confirm-resolve-dialog"] button[type="submit"]:not([disabled])`)),
		chromedp.Click(chromedp.CSS(`[data-testid="confirm-resolve-dialog"] button[type="submit"]`)),
		chromedp.WaitNotPresent(chromedp.CSS(`[data-testid="confirm-resolve-dialog"]`)),
	)
	screenshot(t, ctx, "demo-canary-answered")
	out, _, code := h.run(t, "incidents", "--json", "--config-dir", d.dir)
	if code != 0 || !regexp.MustCompile(`(?s)decoy-env.*?"state":\s*"resolved"|"state":\s*"resolved".*?decoy-env`).MatchString(out) {
		t.Errorf("the decoy's incident is not resolved (exit %d):\n%s", code, out)
	}

	if err := d.interrupt(t); err != nil {
		t.Errorf("kman demo ended with %v", err)
	}
	if _, err := os.Stat(d.dir); !os.IsNotExist(err) {
		t.Errorf("the demo's install is still at %s", d.dir)
	}
}

// screenshot saves what the browser shows when KMAN_SCREENSHOTS names a directory.
func screenshot(t *testing.T, ctx context.Context, name string) {
	t.Helper()
	dir := os.Getenv("KMAN_SCREENSHOTS")
	if dir == "" {
		return
	}
	shot := browserResult(t, ctx, chromedp.FullScreenshot(100))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name+".png"), shot, 0o644); err != nil {
		t.Fatal(err)
	}
}

// A closed terminal ends the demo as Ctrl+C does, and the directory goes with it.
func TestDemoIsDeletedWhenTheTerminalCloses(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no hangup")
	}
	notInContainer(t)
	h := newHome(t)
	for _, sig := range []syscall.Signal{syscall.SIGHUP, syscall.SIGTERM} {
		d := startDemo(t, h)
		if err := d.cmd.Process.Signal(sig); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-d.exited:
			if err != nil {
				t.Errorf("kman demo ended with %v after %v", err, sig)
			}
		case <-time.After(30 * time.Second):
			t.Fatalf("kman demo did not end after %v", sig)
		}
		if _, err := os.Stat(d.dir); !os.IsNotExist(err) {
			t.Errorf("the demo's install is still at %s after %v", d.dir, sig)
		}
	}
}
