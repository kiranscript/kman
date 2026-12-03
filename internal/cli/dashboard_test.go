package cli_test

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/cli"
)

const loginLink = "http://kman.localhost:8312/ui/login/3b6b_fmJ1KQ1XjJ-1k2QLsh8gE6Z6b01T1GTwXyvP_E"

func dashboardCLI(t *testing.T, dir string, env map[string]string, args ...string) (int, string) {
	t.Helper()
	return dashboardCLIAt(t, net.IPv4(127, 0, 0, 1), dir, env, args...)
}

// dashboardCLIAt runs kman dashboard against a fake admin listener bound to ip.
func dashboardCLIAt(t *testing.T, ip net.IP, dir string, env map[string]string, args ...string) (int, string) {
	t.Helper()
	l, err := net.Listen("tcp", net.JoinHostPort(ip.String(), "0"))
	if err != nil {
		t.Skipf("cannot listen on %s: %v", ip, err)
	}
	ts := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/admin/v1/dashboard/login-links" || r.Header.Get("Authorization") != "Bearer test" {
			t.Error("the CLI did not call the login link endpoint with its admin bearer token")
		}
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(map[string]string{"url": loginLink})
	}))
	ts.Listener.Close()
	ts.Listener = l
	ts.Start()
	t.Cleanup(ts.Close)
	env[cli.TokenEnv] = "test"
	env[cli.URLEnv] = ts.URL
	var output bytes.Buffer
	code := cli.Run(t.Context(), append([]string{"dashboard"}, args...), cli.Env{ConfigDir: dir, Getenv: func(k string) string { return env[k] }, Stdout: &output, Stderr: &output})
	return code, output.String()
}

func TestDashboardCommandPutsNoLinkInProcessArguments(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("uses a fake xdg-open")
	}
	dir := t.TempDir()
	exe := filepath.Join(dir, "xdg-open")
	argsPath := filepath.Join(dir, "arguments")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$KMAN_TEST_BROWSER_ARGS.tmp\"\nmv \"$KMAN_TEST_BROWSER_ARGS.tmp\" \"$KMAN_TEST_BROWSER_ARGS\"\n"
	if err := os.WriteFile(exe, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("KMAN_TEST_BROWSER_ARGS", argsPath)
	code, output := dashboardCLI(t, dir, map[string]string{"DISPLAY": ":123"})
	if code != 0 || strings.Contains(output, loginLink) || !strings.Contains(output, "--print-link") {
		t.Fatalf("exit %d, output %q", code, output)
	}
	args, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	file := strings.TrimSpace(string(args))
	if strings.Contains(file, loginLink) || filepath.Dir(file) != filepath.Join(dir, "dashboard-login") || strings.Contains(file, "\n") {
		t.Fatal("browser was not given a single forwarding file path")
	}
	fi, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Errorf("file mode = %o", fi.Mode().Perm())
	}
	raw, err := os.ReadFile(file)
	if err != nil || !strings.Contains(string(raw), loginLink) {
		t.Fatal("the forwarding file does not contain the sign-in link")
	}
}

func TestDashboardOnThisMachinePrintsTheLinkAlone(t *testing.T) {
	for _, tc := range []struct {
		name string
		env  map[string]string
	}{
		{"print-link", map[string]string{}},
		{"wsl", map[string]string{"WSL_DISTRO_NAME": "Ubuntu"}},
	} {
		args := []string(nil)
		if tc.name == "print-link" {
			args = []string{"--print-link"}
		}
		code, output := dashboardCLI(t, t.TempDir(), tc.env, args...)
		if code != 0 || output != loginLink+"\n" {
			t.Errorf("%s: exit %d, want the link alone, got %q", tc.name, code, output)
		}
	}
}

func TestDashboardRemotePrintsATunnelThatNeedsBothAddresses(t *testing.T) {
	for _, tc := range []struct {
		env map[string]string
		wsl bool
	}{
		{map[string]string{}, false},
		{map[string]string{"WSL_DISTRO_NAME": "Ubuntu"}, true},
	} {
		code, output := dashboardCLI(t, t.TempDir(), tc.env, "--remote")
		if !strings.HasPrefix(output, loginLink+"\n") {
			t.Errorf("the link is not first in %q", output)
		}
		for _, want := range []string{loginLink, "ExitOnForwardFailure=yes", "-L 127.0.0.1:8312:127.0.0.1:8312", `-L "[::1]:8312:127.0.0.1:8312"`, "only if your machine has no IPv6 loopback", "Safari before macOS 26", "such as http://localhost:8312."} {
			if code != 0 || !strings.Contains(output, want) {
				t.Errorf("exit %d, missing %q in %q", code, want, output)
			}
		}
		if tc.wsl && !strings.Contains(output, "cannot check the browser's loopback") {
			t.Error("missing WSL note")
		}
	}
}

func TestDashboardOnAnotherMachinePrintsTheTunnelWithoutBeingAsked(t *testing.T) {
	ip := otherMachineAddress(t)
	code, output := dashboardCLIAt(t, ip, t.TempDir(), map[string]string{}, "--print-link")
	if code != 0 || !strings.HasPrefix(output, loginLink+"\n") || !strings.Contains(output, "ExitOnForwardFailure=yes") {
		t.Errorf("exit %d, output %q", code, output)
	}
}

func TestDashboardOverSSHPrintsTheTunnelWithoutBeingAsked(t *testing.T) {
	for _, name := range []string{"SSH_CONNECTION", "SSH_TTY"} {
		code, output := dashboardCLI(t, t.TempDir(), map[string]string{name: "set"}, "--print-link")
		if code != 0 || !strings.HasPrefix(output, loginLink+"\n") || !strings.Contains(output, "ExitOnForwardFailure=yes") {
			t.Errorf("%s: exit %d, output %q", name, code, output)
		}
	}
}

// otherMachineAddress is an address of this machine that is not a loopback one,
// which stands for a kman admin listener on another machine.
func otherMachineAddress(t *testing.T) net.IP {
	t.Helper()
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLoopback() && !n.IP.IsLinkLocalUnicast() {
			return n.IP
		}
	}
	t.Skip("this machine has no address but a loopback one")
	return nil
}

func TestSignInReturnsOnlyToADashboardPath(t *testing.T) {
	for _, next := range []string{"/ui/x;whoami", "/ui/x/../y", "/ui/foo?bar", "//example.com", "/ui/a//b", ""} {
		code, output := dashboardCLI(t, t.TempDir(), map[string]string{}, "--print-link", "--next", next)
		if code == 0 || !strings.Contains(output, "invalid --next") || (next != "" && strings.Contains(output, next)) {
			t.Errorf("unsafe next: exit %d, output %q", code, output)
		}
	}
}

func TestDashboardPrintsTheLinkWhenTheBrowserOpenerFails(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("uses a fake xdg-open")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "xdg-open"), []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	code, output := dashboardCLI(t, dir, map[string]string{"DISPLAY": ":123"})
	if code != 0 || !strings.Contains(output, loginLink) || strings.Contains(output, "ExitOnForwardFailure=yes") {
		t.Fatalf("browser opener failed: exit %d, output %q", code, output)
	}
}
