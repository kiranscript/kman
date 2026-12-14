package main

import (
	"errors"
	"fmt"
	"html/template"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

var forwardPage = template.Must(template.New("dashboard").Parse(`<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0; url={{.}}">
<title>Open kman dashboard</title>
<a href="{{.}}">Open kman dashboard</a>
`))

const (
	forwardDir    = "dashboard-login"
	forwardPrefix = "dashboard-login-"
)

func forwardingPage(configDir, targetURL string, nowFn func() time.Time) (string, error) {
	if configDir == "" {
		return "", errors.New("no config directory")
	}
	dir, err := filepath.Abs(filepath.Join(configDir, forwardDir))
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return "", err
	}
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() {
		return "", fmt.Errorf("%s is not a directory", dir)
	}
	if nowFn != nil {
		entries, _ := os.ReadDir(dir)
		now := nowFn()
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
	f, err := createForwardFile(dir)
	if err != nil {
		return "", err
	}
	err = errors.Join(forwardPage.Execute(f, targetURL), f.Close())
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

func isWSL(goos string, getenv func(string) string) bool {
	if getenv("WSL_DISTRO_NAME") != "" || getenv("WSL_INTEROP") != "" {
		return true
	}
	if goos != "linux" {
		return false
	}
	release, _ := os.ReadFile("/proc/sys/kernel/osrelease")
	return strings.Contains(strings.ToLower(string(release)), "microsoft")
}

func isSSH(getenv func(string) string) bool {
	return getenv("SSH_CONNECTION") != "" || getenv("SSH_TTY") != ""
}

func canLaunchOSBrowser(goos string, getenv func(string) string) bool {
	switch goos {
	case "darwin", "windows":
		return true
	default:
		return getenv("DISPLAY") != "" || getenv("WAYLAND_DISPLAY") != ""
	}
}

func openBrowserOS(goos, path string, getenv func(string) string) error {
	var cmd *exec.Cmd
	switch goos {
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

func oldMacOS(goos string) bool {
	if goos != "darwin" {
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

func browserPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	return admin.DefaultPort(u.Scheme)
}

func printSafariNote(w io.Writer, port string) {
	fmt.Fprintf(w, "Safari before macOS 26 cannot open kman.localhost. Use another browser or set dashboard.url to a localhost origin, such as http://localhost:%s.\n", port)
}

func printDashboardSSHTunnel(w io.Writer, u *url.URL, listenPort string) error {
	port := browserPort(u)
	if !admin.ValidPort(port) {
		return errors.New("the dashboard URL has an invalid port")
	}
	if !admin.ValidPort(listenPort) {
		listenPort = port
	}
	_, err := fmt.Fprintf(w, "%s\n\nIf kman runs on another machine and the dashboard uses a loopback origin, open this SSH tunnel there first.\n"+
		"  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:%[2]s:127.0.0.1:%[3]s -L \"[::1]:%[2]s:127.0.0.1:%[3]s\" user@host\n"+
		"Use this command only if your machine has no IPv6 loopback.\n"+
		"  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:%[2]s:127.0.0.1:%[3]s user@host\n", u, port, listenPort)
	printSafariNote(w, port)
	return err
}

func checkWSL(s *sys) bool {
	if s.onWSL != nil {
		return s.onWSL()
	}
	return isWSL(s.goos, s.getenv)
}

func openDashboardTarget(s *sys, configDir, targetURL, listenPort string, noOpen bool) {
	u, err := url.Parse(targetURL)
	if err != nil {
		fmt.Fprintln(s.stdout, targetURL)
		return
	}
	wsl := checkWSL(s)
	ssh := isSSH(s.getenv)
	openerAvailable := s.openBrowser != nil || canLaunchOSBrowser(s.goos, s.getenv)
	if !noOpen && !wsl && !ssh && s.interactive && openerAvailable && configDir != "" {
		if path, ferr := forwardingPage(configDir, targetURL, s.now); ferr == nil {
			opener := s.openBrowser
			if opener == nil {
				opener = func(p string) error { return openBrowserOS(s.goos, p, s.getenv) }
			}
			if opener(path) == nil {
				fmt.Fprintf(s.stdout, "Opened dashboard: %s\n", targetURL)
				if oldMacOS(s.goos) {
					printSafariNote(s.stderr, browserPort(u))
				}
				return
			}
			os.Remove(path)
		}
	}
	if ssh {
		_ = printDashboardSSHTunnel(s.stdout, u, listenPort)
		return
	}
	fmt.Fprintln(s.stdout, targetURL)
	if wsl {
		fmt.Fprintln(s.stderr, "Under WSL, kman cannot check the browser's loopback addresses on Windows. Check that both are forwarded to WSL.")
	}
}
