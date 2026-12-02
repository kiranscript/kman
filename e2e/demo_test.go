package e2e_test

import (
	"bufio"
	"context"
	"encoding/json"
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
			if strings.Contains(line, "/ui/login/") {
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

// From the demo's link, an operator who has never seen kman presses "Sign in",
// is led to the decoy key's use, answers it, and stops the demo, which leaves
// nothing behind.
func TestDashboardBrowserDemoLeakIsAnswered(t *testing.T) {
	browserOrSkip(t)
	if runtime.GOOS != "linux" {
		t.Skip("the demo is stopped by an interrupt")
	}
	ctx := dashboardBrowserFor(t, 90*time.Second)
	h := newHome(t)
	d := startDemo(t, h)
	if _, err := os.Stat(d.dir); err != nil {
		t.Fatal(err)
	}

	signInBrowser(t, ctx, d.link)
	browserRun(t, ctx, chromedp.WaitVisible(chromedp.CSS(`.demo-guide`)))
	if banner := browserResult(t, ctx, chromedp.Text(chromedp.CSS(`.demo-banner`))); !strings.Contains(banner, "DEMO") {
		t.Errorf("the banner says %q", banner)
	}
	guide := browserResult(t, ctx, chromedp.Text(chromedp.CSS(`.demo-guide`)))
	if !strings.Contains(guide, "A decoy key was just used from") || !strings.Contains(guide, "NL") {
		t.Errorf("the first step says %q", guide)
	}
	screenshot(t, ctx, "demo-first-screen")

	// Open it, and answer it: seen it, then close it.
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`.demo-guide a.button`)),
		chromedp.WaitVisible(chromedp.CSS(`.checklist`)))
	for _, step := range []string{"acknowledge", "resolve"} {
		browserRun(t, ctx,
			chromedp.WaitReady(chromedp.CSS(`html[data-settled]`)),
			chromedp.WaitVisible(chromedp.CSS(`.checklist a.button[href$="/`+step+`"]`)),
			chromedp.Click(chromedp.CSS(`.checklist a.button[href$="/`+step+`"]`)),
			chromedp.WaitVisible(chromedp.CSS(`[data-confirm] button[type="submit"]:not([disabled])`)),
			chromedp.Sleep(300*time.Millisecond),
			chromedp.Click(chromedp.CSS(`[data-confirm] button[type="submit"]`)),
			chromedp.WaitNotPresent(chromedp.CSS(`[data-confirm]`)))
	}
	screenshot(t, ctx, "demo-canary-answered")
	out, _, code := h.run(t, "incidents", "--json", "--config-dir", d.dir)
	if code != 0 || !regexp.MustCompile(`(?s)decoy-env.*?"state":\s*"resolved"|"state":\s*"resolved".*?decoy-env`).MatchString(out) {
		t.Errorf("the decoy's incident is not resolved (exit %d):\n%s", code, out)
	}

	// Back on Needs attention the first step has done its work.
	browserRun(t, ctx, chromedp.Click(chromedp.CSS(`.rail-item[data-section="attention"]`)),
		chromedp.WaitVisible(chromedp.CSS(`#pane .summary`)))
	if n := browserResult(t, ctx, chromedp.Evaluate[int](`document.querySelectorAll('.demo-guide').length`)); n != 0 {
		t.Error("the first step stays after an incident was opened")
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
