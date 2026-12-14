package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/dashboard"
	"github.com/kiranscript/kman/internal/vault"
)

const launchUsage = "kman [--no-open] [--config-dir dir] [--allow-debug]"

// cmdLaunch implements plain `kman`: if a local kman server is already running,
// open /ui/ in the browser (or print the URL) and exit 0; otherwise auto-initialize
// if needed, start the foreground server with the React dashboard, and open/print
// the one-time setup URL (or /ui/ once configured).
func cmdLaunch(ctx context.Context, args []string, s *sys) int {
	fs := flag.NewFlagSet("kman", flag.ContinueOnError)
	fs.SetOutput(s.stderr)
	noOpenFlag := fs.Bool("no-open", false, "print the dashboard URL instead of opening a browser")
	configDir := fs.String("config-dir", "", "the config directory (default ~/.config/kman, or %APPDATA%\\kman on Windows)")
	allowDebug := fs.Bool("allow-debug", false, "skip process hardening that keeps the master key out of core dumps and debuggers")
	fs.Usage = func() {
		fmt.Fprintf(s.stderr, "usage: %s\nLaunch kman in the foreground and open the dashboard (or open it if already running).\n", launchUsage)
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return 0
		}
		return 1
	}
	if fs.NArg() != 0 {
		fs.Usage()
		return 1
	}

	dir := *configDir
	if dir == "" {
		defCfg, _, err := defaultDirs(s.goos, s.getenv)
		if err != nil {
			if cfgEnv := s.getenv("CONFIGURATION_DIRECTORY"); cfgEnv != "" {
				defCfg = cfgEnv
			} else {
				fmt.Fprintln(s.stderr, "kman:", err)
				return 1
			}
		}
		dir = defCfg
	}
	cfgPath := filepath.Join(dir, configFile)

	if targetURL, listenPort, disabled, running := probeRunningDashboard(ctx, cfgPath, s); running {
		if disabled {
			fmt.Fprintln(s.stderr, "kman: server is already running with the dashboard disabled")
			return 1
		}
		openDashboardTarget(s, dir, targetURL, listenPort, *noOpenFlag)
		return 0
	}

	log := slog.New(slog.NewTextHandler(s.stderr, nil))
	extras := serveExtras{
		reactSPA:      true,
		autoInitLocal: true,
		ready: func(_ context.Context, run running) {
			if run.dashboardURL == "" {
				return
			}
			target := run.setupURL
			if target == "" {
				target = run.dashboardURL + "/ui/"
			}
			var listenPort string
			if u, err := url.Parse(run.dashboardURL); err == nil {
				listenPort = u.Port()
			}
			openDashboardTarget(s, dir, target, listenPort, *noOpenFlag)
		},
	}
	if err := serveWith(ctx, s, log, dir, vault.Options{AllowDebug: *allowDebug}, extras); err != nil {
		fmt.Fprintln(s.stderr, "kman:", err)
		return 1
	}
	log.Info("stopped")
	return 0
}

type probeCandidate struct {
	dialAddr   string
	origin     dashboard.Origin
	listenPort string
	disabled   bool
}

func probeRunningDashboard(ctx context.Context, cfgPath string, s *sys) (targetURL, listenPort string, disabled, ok bool) {
	cand, hasCand := buildProbeCandidate(cfgPath, s)
	if !hasCand {
		return "", "", false, false
	}
	if cand.disabled {
		if probeAdminListener(ctx, cand.dialAddr) {
			return "", "", true, true
		}
		return "", "", false, false
	}
	if cand.dialAddr == "" || cand.origin.Host == "" {
		return "", "", false, false
	}
	if probeDashboardStatus(ctx, cand.dialAddr, cand.origin) {
		return cand.origin.String() + "/ui/", cand.listenPort, false, true
	}
	return "", "", false, false
}

func buildProbeCandidate(cfgPath string, s *sys) (probeCandidate, bool) {
	var cfg Config
	var haveCfg bool
	if _, err := os.Stat(cfgPath); err == nil {
		if loaded, lerr := loadConfig(cfgPath, s.getenv); lerr == nil {
			cfg = loaded
			haveCfg = true
		}
	}

	if adminEnv := strings.TrimSpace(s.getenv("KMAN_ADMIN_URL")); adminEnv != "" && !strings.HasPrefix(adminEnv, unixPrefix) {
		u, err := url.Parse(adminEnv)
		if err == nil && u.Host != "" && (u.Scheme == "http" || u.Scheme == "https") {
			port := u.Port()
			if port == "" {
				if u.Scheme == "https" {
					port = "443"
				} else {
					port = "80"
				}
			}
			dialHost := normalizeDialHost(u.Hostname())
			dialAddr := net.JoinHostPort(dialHost, port)
			if haveCfg {
				dash, derr := cfg.planDashboard()
				if derr != nil || dash.addr == "" {
					return probeCandidate{dialAddr: dialAddr, disabled: true}, true
				}
				if dash.origin.Host != "" {
					return probeCandidate{dialAddr: dialAddr, origin: dash.origin, listenPort: port}, true
				}
			}
			origin, oerr := dashboard.ParseOrigin(fmt.Sprintf("%s://kman.localhost:%s", u.Scheme, port), u.Scheme == "https")
			if oerr == nil {
				return probeCandidate{dialAddr: dialAddr, origin: origin, listenPort: port}, true
			}
		}
	}

	if haveCfg {
		dash, err := cfg.planDashboard()
		if err != nil || dash.addr == "" {
			if !strings.HasPrefix(cfg.AdminListen, unixPrefix) {
				if host, port, splitErr := net.SplitHostPort(cfg.AdminListen); splitErr == nil && port != "" && port != "0" {
					return probeCandidate{dialAddr: net.JoinHostPort(normalizeDialHost(host), port), disabled: true}, true
				}
			}
			if cand, ok := readRuntimeCandidate(cfg.DataDir); ok && cand.disabled {
				return cand, true
			}
			return probeCandidate{}, false
		}
		host, port, splitErr := net.SplitHostPort(dash.addr)
		if splitErr != nil || port == "" || port == "0" {
			if cand, ok := readRuntimeCandidate(cfg.DataDir); ok && !cand.disabled {
				return cand, true
			}
			return probeCandidate{}, false
		}
		origin, oerr := resolveDashboardOrigin(dash, "")
		if oerr != nil {
			return probeCandidate{}, false
		}
		return probeCandidate{
			dialAddr:   net.JoinHostPort(normalizeDialHost(host), port),
			origin:     origin,
			listenPort: port,
		}, true
	}

	addr := s.getenv(adminListenEnv)
	if addr == "" {
		addr = defaultAdminListen
	}
	if strings.HasPrefix(addr, unixPrefix) {
		return probeCandidate{}, false
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil || port == "" || port == "0" {
		return probeCandidate{}, false
	}
	origin, err := dashboard.ParseOrigin("http://kman.localhost:"+port, false)
	if err != nil {
		return probeCandidate{}, false
	}
	return probeCandidate{
		dialAddr:   net.JoinHostPort(normalizeDialHost(host), port),
		origin:     origin,
		listenPort: port,
	}, true
}

func normalizeDialHost(host string) string {
	if host == "" || host == "0.0.0.0" || host == "::" || strings.EqualFold(host, "localhost") {
		return "127.0.0.1"
	}
	return host
}

func isLoopbackDialAddr(dialAddr string) bool {
	host, _, err := net.SplitHostPort(dialAddr)
	if err != nil {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.Unmap().IsLoopback()
}

func probeDashboardStatus(ctx context.Context, dialAddr string, origin dashboard.Origin) bool {
	pctx, cancel := context.WithTimeout(ctx, 750*time.Millisecond)
	defer cancel()

	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(dctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(dctx, network, dialAddr)
		},
	}
	if origin.Scheme == "https" && isLoopbackDialAddr(dialAddr) {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	defer tr.CloseIdleConnections()

	client := &http.Client{Transport: tr, Timeout: 750 * time.Millisecond}
	req, err := http.NewRequestWithContext(pctx, http.MethodGet, origin.String()+"/ui/api/auth/status", nil)
	if err != nil {
		return false
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Frame-Options") != "DENY" {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return false
	}
	var st struct {
		NeedsSetup *bool `json:"needs_setup"`
	}
	return json.Unmarshal(raw, &st) == nil && st.NeedsSetup != nil
}

func probeAdminListener(ctx context.Context, dialAddr string) bool {
	if dialAddr == "" {
		return false
	}
	pctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	client := &http.Client{
		Transport: &http.Transport{Proxy: nil},
		Timeout:   500 * time.Millisecond,
	}
	req, err := http.NewRequestWithContext(pctx, http.MethodGet, "http://"+dialAddr+"/admin/v1/openapi.json", nil)
	if err != nil {
		return false
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

const runtimeAddrFile = ".kman-serve-addr"

func writeRuntimeServeAddr(dataDir, dashName string, disabled bool, dashboardURL string, ls []*listener) string {
	if dataDir == "" {
		return ""
	}
	targetName := dashName
	if disabled || targetName == "" {
		targetName = "admin"
	}
	var dialAddr string
	for _, l := range ls {
		if l.name != targetName || l.l == nil {
			continue
		}
		if _, ok := l.l.Addr().(*net.TCPAddr); !ok {
			return ""
		}
		host, port, err := net.SplitHostPort(l.l.Addr().String())
		if err != nil || port == "" {
			return ""
		}
		dialAddr = net.JoinHostPort(normalizeDialHost(host), port)
		break
	}
	if dialAddr == "" {
		return ""
	}
	path := filepath.Join(dataDir, runtimeAddrFile)
	payload := fmt.Sprintf("%t\t%s\t%s\n", disabled, dialAddr, dashboardURL)
	if err := os.WriteFile(path, []byte(payload), fileMode); err != nil {
		return ""
	}
	return path
}

func readRuntimeCandidate(dataDir string) (probeCandidate, bool) {
	if dataDir == "" {
		return probeCandidate{}, false
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, runtimeAddrFile))
	if err != nil {
		return probeCandidate{}, false
	}
	parts := strings.Split(strings.TrimSpace(string(raw)), "\t")
	if len(parts) != 3 {
		return probeCandidate{}, false
	}
	disabled := parts[0] == "true"
	dialAddr := strings.TrimSpace(parts[1])
	dashURL := strings.TrimSpace(parts[2])
	if dialAddr == "" {
		return probeCandidate{}, false
	}
	if disabled {
		return probeCandidate{dialAddr: dialAddr, disabled: true}, true
	}
	u, err := url.Parse(dashURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return probeCandidate{}, false
	}
	origin, err := dashboard.ParseOrigin(dashURL, u.Scheme == "https")
	if err != nil {
		return probeCandidate{}, false
	}
	_, port, err := net.SplitHostPort(dialAddr)
	if err != nil || port == "" {
		return probeCandidate{}, false
	}
	return probeCandidate{
		dialAddr:   dialAddr,
		origin:     origin,
		listenPort: port,
	}, true
}
