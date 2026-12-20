package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// The health routes on the proxy listener (#285). They sit under /kman/, a
// path no provider API uses, so they never hide an upstream's own path: the
// proxy forwards every other path to the key's upstream.
const (
	livePath  = "/kman/healthz"
	readyPath = "/kman/readyz"
)

// readyEvery is how long a readiness answer is reused. The routes need no
// credential, so this bounds how often a caller can make kman take the store's
// write lock.
const readyEvery = time.Second

// readyTimeout bounds the store probe: a store that hangs reports failing
// instead of holding the health check open.
const readyTimeout = 2 * time.Second

// readiness is what /kman/readyz checks.
type readiness struct {
	// masterKey reports whether the master key has unlocked the data key, which
	// the vault holds from startup until shutdown.
	masterKey func() bool
	// store takes the store's write lock and lets it go, writing nothing.
	store func(context.Context) error
	// spendRefused reports whether spend has failed to reach the store for so
	// long that capped keys are refused (meter.FailClosedAfter).
	spendRefused func(time.Time) bool
	now          func() time.Time
	log          *slog.Logger

	mu   sync.Mutex
	at   time.Time   // when last was taken; zero before the first probe
	last readyReport // the answer reused until readyEvery has passed
}

// readyReport is the body of /kman/readyz. It names each check and whether it
// passed, and nothing else: no key, upstream, path or error text.
type readyReport struct {
	Status string      `json:"status"`
	Checks readyChecks `json:"checks"`
}

type readyChecks struct {
	MasterKey  string `json:"master_key"`
	Store      string `json:"store"`
	SpendFlush string `json:"spend_flush"`
}

// What the health routes answer.
const (
	statusLive     = "ok"
	statusReady    = "ready"
	statusNotReady = "not_ready"
	checkOK        = "ok"
	checkFailing   = "failing"
)

// statusBody is /kman/healthz's body, and the part of either body that kman
// healthcheck prints.
type statusBody struct {
	Status string `json:"status"`
}

func (r readyReport) ready() bool { return r.Status == statusReady }

func checkResult(ok bool) string {
	if ok {
		return checkOK
	}
	return checkFailing
}

// report probes, or reuses the answer of the last second.
func (rd *readiness) report(ctx context.Context) readyReport {
	rd.mu.Lock()
	defer rd.mu.Unlock()
	now := rd.now()
	if !rd.at.IsZero() && now.Sub(rd.at) < readyEvery {
		return rd.last
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), readyTimeout)
	defer cancel()
	storeErr := rd.store(ctx)
	r := readyReport{Checks: readyChecks{
		MasterKey:  checkResult(rd.masterKey()),
		Store:      checkResult(storeErr == nil),
		SpendFlush: checkResult(!rd.spendRefused(now)),
	}}
	r.Status = statusNotReady
	if r.Checks == (readyChecks{checkOK, checkOK, checkOK}) {
		r.Status = statusReady
	}
	// A change is logged once, with what the body leaves out.
	if rd.at.IsZero() && !r.ready() || !rd.at.IsZero() && r != rd.last {
		if r.ready() {
			rd.log.Info("kman is ready again")
		} else {
			rd.log.Warn("kman is not ready", "master_key", r.Checks.MasterKey, "store", r.Checks.Store, "store_err", storeErr, "spend_flush", r.Checks.SpendFlush)
		}
	}
	rd.at, rd.last = now, r
	return r
}

// withHealth serves the health routes in front of the proxy. A path is matched
// exactly: http.ServeMux would also clean and redirect the paths it forwards,
// which the proxy must pass on as they came.
func withHealth(proxy http.Handler, rd *readiness) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if path != livePath && path != readyPath {
			proxy.ServeHTTP(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		code, body := http.StatusOK, any(statusBody{statusLive})
		if path == readyPath {
			rep := rd.report(r.Context())
			if !rep.ready() {
				code = http.StatusServiceUnavailable
			}
			body = rep
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(code)
		if r.Method == http.MethodHead {
			return
		}
		_ = json.NewEncoder(w).Encode(body)
	})
}

// healthcheckUsage is the usage of kman healthcheck.
const healthcheckUsage = "healthcheck [--config-dir dir] [--url url] [--live]"

// healthcheckTimeout bounds one check, longer than the readiness store probe.
const healthcheckTimeout = 5 * time.Second

// cmdHealthcheck asks a running kman whether it is ready, for a container
// HEALTHCHECK or a monitor with no curl: the image has none. It exits 0 when
// the answer is 200 and 1 otherwise.
func cmdHealthcheck(ctx context.Context, args []string, s *sys) int {
	fs := flag.NewFlagSet("healthcheck", flag.ContinueOnError)
	fs.SetOutput(s.stderr)
	configDir := fs.String("config-dir", "", "the config directory whose kman.yaml names the proxy listener (default ~/.config/kman, or %APPDATA%\\kman on Windows)")
	target := fs.String("url", "", "the URL to ask instead, such as http://127.0.0.1:8080"+readyPath)
	live := fs.Bool("live", false, "ask only whether the process answers ("+livePath+"), not whether it can serve ("+readyPath+")")
	if ok, code := parseFlags(fs, args, healthcheckUsage, commandSummaries["healthcheck"], s); !ok {
		return code
	}
	if fs.NArg() != 0 {
		fmt.Fprintln(s.stderr, "usage: kman "+healthcheckUsage)
		return 1
	}
	u := *target
	if u == "" {
		var err error
		if u, err = healthcheckURL(*configDir, *live, s); err != nil {
			fmt.Fprintf(s.stderr, "kman healthcheck: %v; pass --url\n", err)
			return 1
		}
	}
	ctx, cancel := context.WithTimeout(ctx, healthcheckTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		fmt.Fprintln(s.stderr, "kman healthcheck:", err)
		return 1
	}
	// No ambient proxy: the check is of this kman, not of whatever HTTPS_PROXY names.
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	resp, err := client.Do(req)
	if err != nil {
		fmt.Fprintln(s.stderr, "kman healthcheck:", err)
		return 1
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<10))
	if resp.StatusCode != http.StatusOK {
		fmt.Fprintf(s.stderr, "kman healthcheck: %s: %s %s\n", u, resp.Status, strings.TrimSpace(string(body)))
		return 1
	}
	var answer statusBody
	_ = json.Unmarshal(body, &answer)
	fmt.Fprintln(s.stdout, answer.Status)
	return 0
}

// healthcheckURL is where kman.yaml says the proxy listens, as a client on this
// machine reaches it: an unspecified address is dialled on loopback.
func healthcheckURL(configDir string, live bool, s *sys) (string, error) {
	configDir, err := resolveConfigDir(configDir, s)
	if err != nil {
		return "", err
	}
	cfg, err := loadConfig(filepath.Join(configDir, configFile), s.getenv)
	if err != nil {
		return "", err
	}
	host, port, err := net.SplitHostPort(cfg.ProxyListen)
	if err != nil {
		return "", fmt.Errorf("proxy_listen %q: %w", cfg.ProxyListen, err)
	}
	if ip := net.ParseIP(host); host == "" || ip.IsUnspecified() {
		host = "127.0.0.1"
		if ip != nil && ip.To4() == nil {
			host = "::1"
		}
	}
	scheme := "http"
	if cfg.TLS.Proxy.enabled() {
		scheme = "https"
	}
	path := readyPath
	if live {
		path = livePath
	}
	return scheme + "://" + net.JoinHostPort(host, port) + path, nil
}
