package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"html/template"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

func cmdWebDashboard(ctx context.Context, c *call) error {
	fs := c.flags("dashboard [--print-link] [--next path] [--config-dir dir]", false)
	printLink := fs.Bool("print-link", false, "print the sign-in link and SSH tunnel commands instead of opening a browser")
	var next string
	fs.Func("next", "return to this dashboard path after signing in", func(value string) error {
		next = value
		return nil
	})
	if _, err := c.parse(fs, 0, 0); err != nil {
		return err
	}
	var invalidNext bool
	fs.Visit(func(f *flag.Flag) {
		invalidNext = invalidNext || (f.Name == "next" && !admin.ValidDashboardPath(next))
	})
	if invalidNext {
		return errors.New("invalid --next: use a dashboard path beginning with /ui/")
	}
	cl, login, err := c.connect()
	if err != nil {
		return err
	}
	result, err := cl.CreateDashboardLoginLink(ctx, admin.CreateDashboardLoginLinkRequest{Next: next})
	if err != nil {
		return c.explain(err, login)
	}
	u, err := url.Parse(result.URL)
	if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		!strings.HasPrefix(u.Path, "/ui/login/") {
		return errors.New("the server did not return a dashboard sign-in URL")
	}
	wsl := c.env.Getenv("WSL_DISTRO_NAME") != "" || c.env.Getenv("WSL_INTEROP") != "" || (c.env.OnWSL != nil && c.env.OnWSL())
	if wsl {
		fmt.Fprintln(c.env.Stderr, "Under WSL, kman cannot check the browser's loopback addresses on Windows. Check that both are forwarded to WSL.")
	}
	if !*printLink && !wsl {
		if path, err := c.forwardingPage(u.String()); err == nil {
			if openDashboardPage(path, c.env.Getenv) == nil {
				fmt.Fprintln(c.env.Stdout, "If the dashboard did not open, run kman dashboard --print-link.")
				if oldMacOS() {
					printSafariNote(c.env.Stderr)
				}
				return nil
			}
			os.Remove(path)
		}
	}
	return printDashboardLink(c.env.Stdout, u, result.ListenPort)
}

var forwardPage = template.Must(template.New("dashboard").Parse(`<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0; url={{.}}">
<title>Open kman dashboard</title>
<a href="{{.}}">Open kman dashboard</a>
`))

const forwardPrefix = "dashboard-login-"

func (c *call) forwardingPage(link string) (string, error) {
	if c.configDir == "" {
		return "", errors.New("no config directory")
	}
	dir, err := filepath.Abs(c.configDir)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if c.env.Now != nil {
		entries, _ := os.ReadDir(dir)
		now := c.env.Now()
		for _, entry := range entries {
			name := entry.Name()
			if !entry.Type().IsRegular() || !strings.HasPrefix(name, forwardPrefix) || !strings.HasSuffix(name, ".html") {
				continue
			}
			if st, err := entry.Info(); err == nil && now.Sub(st.ModTime()) >= time.Minute {
				os.Remove(filepath.Join(dir, name))
			}
		}
	}
	f, err := createDashboardForwardFile(dir)
	if err != nil {
		return "", err
	}
	err = errors.Join(forwardPage.Execute(f, link), f.Close())
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

func openDashboardPage(path string, getenv func(string) string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", path)
	case "windows":
		cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", path)
	default:
		if getenv("DISPLAY") == "" && getenv("WAYLAND_DISPLAY") == "" {
			return errors.New("no graphical session")
		}
		cmd = exec.Command("xdg-open", path)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	// A desktop opener can refuse immediately, for example without a default
	// browser. A running browser may keep the opener alive until it closes.
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	started := time.NewTimer(300 * time.Millisecond)
	defer started.Stop()
	select {
	case err := <-done:
		return err
	case <-started.C:
		return nil
	}
}

func oldMacOS() bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	version, err := exec.Command("/usr/bin/sw_vers", "-productVersion").Output()
	if err != nil {
		return false
	}
	major, _, _ := strings.Cut(strings.TrimSpace(string(version)), ".")
	n, err := strconv.Atoi(major)
	return err == nil && n < 26
}

func printSafariNote(w io.Writer) {
	fmt.Fprintln(w, "Safari before macOS 26 cannot open kman.localhost. Use another browser or set dashboard.url to a localhost origin, such as http://localhost:8081.")
}

func printDashboardLink(w io.Writer, u *url.URL, listenPort string) error {
	port := u.Port()
	if port == "" {
		port = "80"
		if u.Scheme == "https" {
			port = "443"
		}
	}
	if !validTunnelPort(port) {
		return errors.New("the dashboard URL has an invalid port")
	}
	if !validTunnelPort(listenPort) {
		listenPort = port
	}
	_, err := fmt.Fprintf(w, "%s\n\nIf kman runs on another machine and the dashboard uses a loopback origin, open this SSH tunnel there first.\n"+
		"  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:%[2]s:127.0.0.1:%[3]s -L \"[::1]:%[2]s:127.0.0.1:%[3]s\" user@host\n"+
		"Use this command only if your machine has no IPv6 loopback.\n"+
		"  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:%[2]s:127.0.0.1:%[3]s user@host\n", u, port, listenPort)
	printSafariNote(w)
	return err
}

func validTunnelPort(port string) bool {
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n != 0 && strconv.FormatUint(n, 10) == port
}
