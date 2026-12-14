package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/adminapi"
	"github.com/kiranscript/kman/internal/alerts"
	"github.com/kiranscript/kman/internal/dashboard"
	"github.com/kiranscript/kman/internal/detect"
	"github.com/kiranscript/kman/internal/gateway"
	"github.com/kiranscript/kman/internal/meter"
	"github.com/kiranscript/kman/internal/policy/geoip"
	"github.com/kiranscript/kman/internal/pricing"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

// canaryRule is the rule a canary's use raises its incident under.
const canaryRule = "canary"

// shutdownGrace is how long serve waits for requests in flight once asked
// to stop.
const shutdownGrace = 10 * time.Second

// serveUsage is the usage of kman serve.
const serveUsage = "serve [--config-dir dir] [--allow-debug]"

// cmdServe runs kman: it reads kman.yaml once, opens the store, unwraps the
// data key, and serves the proxy and admin listeners until ctx ends.
func cmdServe(ctx context.Context, args []string, s *sys) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(s.stderr)
	configDir := fs.String("config-dir", "", "the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\\kman on Windows)")
	allowDebug := fs.Bool("allow-debug", false, "skip the process hardening that keeps the master key out of core dumps and debuggers")
	if ok, code := parseFlags(fs, args, serveUsage, offlineSummaries["serve"], s); !ok {
		return code
	}
	if fs.NArg() != 0 {
		fmt.Fprintln(s.stderr, "usage: kman "+serveUsage)
		return 1
	}
	log := slog.New(slog.NewTextHandler(s.stderr, nil))
	if err := runServe(ctx, s, log, *configDir, vault.Options{AllowDebug: *allowDebug}); err != nil {
		fmt.Fprintln(s.stderr, "kman serve:", err)
		return 1
	}
	// Logged once the vault is wiped and the store closed.
	log.Info("stopped")
	return 0
}

func serve(ctx context.Context, s *sys, log *slog.Logger, configDir string, opts vault.Options) error {
	return serveWith(ctx, s, log, configDir, opts, serveExtras{})
}

// serveExtras is what kman / kman demo adds to a run of serve. A real run of kman serve has none.
type serveExtras struct {
	// geo places client addresses when kman.yaml names no GeoIP database.
	geo gateway.Geo
	// flushEvery is how long events wait to be stored; zero is the default.
	flushEvery time.Duration
	// demo makes the dashboard say it is a demo.
	demo *dashboard.Demo
	// reactSPA forces serving the embedded React SPA dashboard without KMAN_REACT_DASHBOARD=1.
	reactSPA bool
	// autoInitLocal allows plain kman to auto-initialize with a local file master key if uninitialized.
	autoInitLocal bool
	// ready is called, in a goroutine of its own, once the listeners serve. It
	// must return soon after ctx ends: serve waits for it before it shuts down.
	ready func(ctx context.Context, running running)
}

// running is what a run of serve tells whoever started it, once it serves.
type running struct {
	svc *admin.Service
	// The addresses a client on this machine reaches each listener at. The
	// dashboard's is its origin.
	proxyURL, adminURL, dashboardURL, setupURL string
}

func serveWith(ctx context.Context, s *sys, log *slog.Logger, configDir string, opts vault.Options, extras serveExtras) error {
	if configDir == "" {
		dir, _, err := defaultDirs(s.goos, s.getenv)
		if err != nil {
			if cfgEnv := s.getenv("CONFIGURATION_DIRECTORY"); cfgEnv != "" {
				dir = cfgEnv
			} else {
				return err
			}
		}
		configDir = dir
	}
	cfgPath := filepath.Join(configDir, configFile)
	autoInited := false
	if _, statErr := os.Stat(cfgPath); errors.Is(statErr, os.ErrNotExist) {
		switch {
		case extras.autoInitLocal:
			if err := autoInit(s, configDir, false, opts); err != nil {
				return err
			}
			autoInited = true
		case hasExternalMasterKey(s.getenv):
			if err := autoInit(s, configDir, true, opts); err != nil {
				return err
			}
			autoInited = true
		default:
			return fmt.Errorf("%s does not exist: run kman or kman init, or supply an external master key (%s, %s, or CREDENTIALS_DIRECTORY)",
				cfgPath, vault.EnvVar, keyFileEnv)
		}
	}
	cfg, err := loadConfig(cfgPath, s.getenv)
	if err != nil {
		return err
	}
	if autoInited {
		log.Info("auto-initialized kman install", "config_dir", configDir, "data_dir", cfg.DataDir, "key_source", cfg.KeySource)
	}
	dash, err := cfg.planDashboard()
	if err != nil {
		log.Warn("dashboard disabled", "reason", err)
	}
	// serve never initialises an empty data directory: store.Open would.
	if _, err := os.Stat(filepath.Join(cfg.DataDir, store.FileName)); err != nil {
		return fmt.Errorf("%s holds no kman database (%v): run kman init to set up an install; serve never creates one", cfg.DataDir, err)
	}
	if cfg.MasterKeyFile != "" {
		within, err := inside(cfg.DataDir, cfg.MasterKeyFile)
		if err != nil {
			return err
		}
		if within {
			if !cfg.AllowKeyInDataDir {
				return fmt.Errorf("%s: %w. Move it out, or set allow_key_in_data_dir: true if you accept that", cfg.MasterKeyFile, errKeyInDataDir)
			}
			log.Warn("the master key file is inside the data directory (allow_key_in_data_dir is set)", "path", cfg.MasterKeyFile)
		}
	}
	src, err := keySource(cfg, s.stderr, func() ([]byte, error) {
		return s.passphrase("kman: passphrase for " + cfg.MasterKeyFile + ": ")
	})
	if err != nil {
		return err
	}

	geoDB, countryPath, asnPath, err := openGeoIPOnStartup(cfg)
	if err != nil {
		return err
	}
	geoHolder := geoip.NewHolder(geoDB)
	defer geoHolder.Close()
	geoTracker := newGeoIPTracker(geoHolder, countryPath, asnPath, extras.geo != nil)

	st, err := store.Open(ctx, store.Options{Dir: cfg.DataDir, Now: s.now(), Logger: log})
	if err != nil {
		return err
	}
	defer st.Close()
	var dk store.DataKey
	if err := st.Do(ctx, func(tx *store.Tx) error {
		dk, err = tx.CurrentDataKey()
		return err
	}); err != nil {
		return err
	}
	v, err := vault.Unlock(src, vault.WrappedKey{ID: dk.ID, Nonce: dk.Nonce, Wrapped: dk.Wrapped, Fingerprint: dk.KEKFingerprint}, opts)
	if err != nil {
		return err
	}
	defer v.Close()

	reg := registry.New()
	prices := pricing.NewPrices(pricing.Builtin())
	var spend *meter.Meter // made once the settings are read, which the service reads
	// Alerts reach the network only through the channels the operator added
	// (ADR 0008). The vault holds each channel's address once admin has loaded it.
	var svc *admin.Service       // made below, after alerts, which it calls; the warnings read its settings
	var incidents *detect.Engine // made just below, after alerts, which it alerts through and which records a canary's use with it
	var dashboardReady atomic.Bool
	alert := alerts.New(alerts.Options{Store: st, Secret: v.Credential, Now: s.now, Log: log,
		DashboardURL: func() string {
			if dashboardReady.Load() {
				return dash.origin.String()
			}
			return ""
		},
		Limits: alertLimits, Settings: alertSettings(func() *admin.Service { return svc }),
		CanaryIncident: func(tx *store.Tx, keyID string, at time.Time, ev store.Evidence) (int64, bool, error) {
			// A canary's use opens or escalates the canary's incident. The canary's
			// alert is its own, so the engine queues none (ADR 0013, ADR 0014).
			out, err := incidents.Raise(tx, detect.Detection{KeyID: keyID, Rule: canaryRule, Severity: store.SeverityCritical, At: at, Evidence: ev, Silent: true})
			return out.Incident.ID, out.Change != detect.Repeated, err
		}})
	incidents = detect.New(detect.Options{Store: st, Now: s.now, Alerts: alert, Log: log, KeyLabel: incidentKeyLabel})
	// The event bus is made before the admin service, which streams from it.
	pipe := startEvents(ctx, st, log, alert, incidents, extras.flushEvery)
	defer pipe.stop() // a second time is harmless: the first stop is below
	// The update check is the one thing kman asks the network by itself, and only
	// when the operator turned it on (ADR 0008).
	var proxyPrefixes, dashPrefixes atomic.Pointer[[]netip.Prefix]
	loadPrefixes := func(p *atomic.Pointer[[]netip.Prefix]) []netip.Prefix {
		if v := p.Load(); v != nil {
			return *v
		}
		return nil
	}
	current, commitStamp, builtStamp, modified := stamp()
	if commitStamp != "" && modified && commit == "" {
		commitStamp += " (modified)"
	}
	hc := releaseClient(s)
	updates := newLiveUpdateChecker(current, s.now, func(ctx context.Context) (release, error) { return fetchLatest(ctx, hc, current) })
	retention := newToggleRunner(func(runCtx context.Context) {
		svc.RunRetention(runCtx, admin.DefaultRetention, retentionReport(log))
	})
	applySettings := func(st admin.Settings) {
		pp := proxyNetworks("trusted_proxies", st.TrustedProxies)
		proxyPrefixes.Store(&pp)
		dp := proxyNetworks("dashboard.trusted_proxies", st.DashboardTrustedProxies)
		dashPrefixes.Store(&dp)
		updates.SetEnabled(st.UpdateCheck)
		retention.SetEnabled(st.Retention != retentionKeepEverything)
	}
	defaults := cfg.settingDefaults()
	var proxyURL, dashboardURL, dashboardPort string // assigned after binding, before the first admin request
	var adminKeySource vault.KeySource
	if cfg.KeySource != keySourcePassphrase {
		adminKeySource = src
	}
	adminOpts := admin.Options{
		GeoIP:           geoIPStatus(geoHolder, extras.geo != nil),
		GeoIPStatus:     geoTracker.status,
		UpdateGeoIP:     geoTracker.updater(cfg, s.now),
		ProxyURL:        func() string { return proxyURL },
		DashboardOrigin: func() (string, string) { return dashboardURL, dashboardPort },
		Events:          pipe.bus,
		Store:           st,
		Now:             s.now,
		Vault:           v,
		KeySource:       adminKeySource,
		KeySourceType:   cfg.KeySource,
		MasterKeyFile:   cfg.MasterKeyFile,
		VaultOptions:    opts,
		Version:         current,
		Commit:          commitStamp,
		BuiltAt:         builtStamp,
		Demo:            extras.demo != nil,
		Presets:         profiles.Presets(),
		Apply:           reg.Apply,
		Prices:          builtinPrices,
		Alerts:          alert,
		ApplyPrices:     publishOverrides(prices),
		NormalizePolicy: normalizePolicy(geoHolder),
		TryPolicy:       tryPolicy(reg, prices, s.now),
		Spend:           func(keyID, policyJSON string) admin.KeySpend { return keySpend(spend, s.now(), keyID, policyJSON) },
		ReloadMeter: func(ctx context.Context, at time.Time) error {
			if spend != nil {
				return spend.Reload(ctx, at)
			}
			return nil
		},
		Update:           updates.Status,
		SettingDefaults:  &defaults,
		OnSettingsChange: applySettings,
	}
	svc = admin.New(adminOpts)
	if err := svc.Load(ctx); err != nil {
		return err
	}
	initialSettings, err := svc.Settings(admin.WithCaller(ctx, admin.Caller{Actor: "system:serve"}))
	if err != nil {
		return err
	}
	applySettings(initialSettings)
	if err := checkCountryLocks(reg.Snapshot(), geoHolder); err != nil {
		return err
	}
	settleCtx, stopSettling := context.WithCancel(ctx)
	settleDone := make(chan struct{})
	go func() { svc.RunSettling(settleCtx); close(settleDone) }() // a grace that has ended turns its secret into a retired one
	defer func() { stopSettling(); <-settleDone }()
	// Incidents that nobody acknowledged expire when they have been quiet for 7 days.
	sweepCtx, stopSweep := context.WithCancel(ctx)
	sweepDone := make(chan struct{})
	go func() { incidents.RunSweep(sweepCtx); close(sweepDone) }()
	defer func() { stopSweep(); <-sweepDone }()
	// Retention prunes at startup and then daily, unless the operator keeps everything.
	retainCtx, stopRetaining := context.WithCancel(ctx)
	retainDone := make(chan struct{})
	go func() { retention.Run(retainCtx); close(retainDone) }()
	defer func() { stopRetaining(); <-retainDone }()
	updateCtx, stopUpdates := context.WithCancel(ctx)
	updateDone := make(chan struct{})
	go func() { updates.Run(updateCtx); close(updateDone) }()
	defer func() { stopUpdates(); <-updateDone }()
	spend, err = startMeter(ctx, s, log, svc, st, prices)
	if err != nil {
		return err
	}
	meterCtx, stopMeter := context.WithCancel(ctx)
	defer stopMeter()
	meterDone := make(chan struct{})
	go func() { spend.Run(meterCtx); close(meterDone) }()
	alertCtx, stopAlerts := context.WithCancel(context.WithoutCancel(ctx))
	alertsDone := make(chan struct{})
	go func() { alert.Run(alertCtx); close(alertsDone) }()
	defer func() { stopAlerts(); <-alertsDone }() // what is undelivered waits in the outbox for the next run
	// Spend and key expiry warnings are checked at start and then every minute.
	watchCtx, stopWatch := context.WithCancel(ctx)
	watchDone := make(chan struct{})
	go func() { alert.RunWatch(watchCtx); close(watchDone) }()
	defer func() { stopWatch(); <-watchDone }()
	baseMetrics := pipe.handler(s.now, priceDataGenerated())
	withUpdateMetrics := pipe.handler(s.now, priceDataGenerated(), updateMetric(updates.checker))
	metrics := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if updates.Enabled() {
			withUpdateMetrics.ServeHTTP(w, r)
			return
		}
		baseMetrics.ServeHTTP(w, r)
	})
	gwOpts := gateway.Options{Routes: reg, Vault: v, Now: s.now, Log: log, Meter: spend, Events: pipe.bus,
		TrustedProxiesFunc: func() []netip.Prefix { return loadPrefixes(&proxyPrefixes) }}
	if extras.geo != nil {
		gwOpts.Geo = fallbackGeo{primary: geoHolder, fallback: extras.geo}
	} else {
		gwOpts.Geo = geoHolder
	}
	proxy := gateway.New(gwOpts)
	ls, err := listen(cfg, dash, log, proxy, adminHandler(svc, log, metrics))
	if err != nil {
		return err
	}
	proxyURL = ls[0].localURL(cfg.ProxyListen)
	var ui *dashboard.Server
	reactSPA := dash.addr != "" && (extras.reactSPA || autoInited || strings.TrimSpace(s.getenv("KMAN_REACT_DASHBOARD")) == "1")
	var setupURL string
	if dash.addr != "" {
		origin := dash.origin
		for _, l := range ls {
			if l.name != dash.name() {
				continue
			}
			_, dashboardPort, _ = net.SplitHostPort(l.l.Addr().String())
			if origin.Host == "" {
				origin, err = dashboard.ParseOrigin("http://kman.localhost:"+dashboardPort, false)
				if err != nil {
					for _, l := range ls {
						l.l.Close()
					}
					return err
				}
			}
			dashboardURL = origin.String()
			break
		}
		ui = dashboard.New(origin, svc, dashboard.Options{
			Log:      log,
			Now:      s.now,
			Demo:     extras.demo,
			ReactSPA: reactSPA,
			// Not the proxy listener's trusted_proxies: see DashboardConfig.
			ClientIP: func(r *http.Request) string {
				if ip := gateway.ClientIP(r, loadPrefixes(&dashPrefixes)); ip.IsValid() {
					return ip.String()
				}
				return ""
			},
		})
		v1 := adminapi.HandlerWith("/ui/api/v1", svc, log, func(w http.ResponseWriter, r *http.Request, info adminapi.RouteInfo) (context.Context, bool) {
			return ui.AuthorizeUIAPIRoute(w, r, info.ID)
		})
		ui.MountUIAPI("/ui/api/v1", v1)
		ui.MountUIAPI("/ui/api/system", ui.SystemHandler(svc))
		defer ui.Close() // runs after the listeners have stopped
		for _, l := range ls {
			if l.name == dash.name() {
				l.srv.Handler = ui.Wrap(l.srv.Handler)
			}
		}
		if reactSPA && dashboardURL != "" && extras.demo == nil {
			needs, err := svc.NeedsOperatorSetup(ctx)
			if err != nil {
				for _, l := range ls {
					l.l.Close()
				}
				return err
			}
			if needs {
				tok, err := svc.CreateSetupToken(ctx, admin.SetupPurposeSetup)
				if err != nil {
					for _, l := range ls {
						l.l.Close()
					}
					return err
				}
				setupURL = dashboardURL + "/ui/setup/" + tok.Token
			}
		}
	}
	if cfg.MetricsListen != "" {
		ml, err := newListener("metrics", cfg.MetricsListen, ListenerTLS{}, metricsOnly(metrics), log)
		if err != nil {
			for _, l := range ls {
				l.l.Close()
			}
			return err
		}
		if host, _ := tcpAddr("metrics_listen", cfg.MetricsListen); !isLoopback(host) {
			log.Warn("metrics_listen is not a loopback address, and it serves metrics with no authentication", "addr", cfg.MetricsListen)
		}
		ls = append(ls, ml)
	}
	errs := make(chan error, len(ls))
	for _, l := range ls {
		go func() { errs <- l.serve() }()
	}
	if extras.demo == nil {
		if rtPath := writeRuntimeServeAddr(cfg.DataDir, dash.name(), dash.addr == "", dashboardURL, ls); rtPath != "" {
			defer os.Remove(rtPath)
		}
	}
	dashboardReady.Store(true)
	log.Info("kman is running")
	if dash.addr != "" {
		switch {
		case reactSPA && setupURL != "":
			log.Info("dashboard setup required", "url", setupURL)
		case reactSPA:
			log.Info("dashboard ready", "url", dashboardURL+"/ui/")
		default:
			log.Info("dashboard: run kman dashboard")
		}
	}
	readyCtx, stopReady := context.WithCancel(ctx)
	defer stopReady()
	readyDone := make(chan struct{})
	if extras.ready != nil {
		adminURL := ""
		for _, l := range ls {
			if l.name == "admin" {
				adminURL = l.localURL(cfg.AdminListen)
				break
			}
		}
		go func() {
			defer close(readyDone)
			extras.ready(readyCtx, running{svc: svc, proxyURL: proxyURL, adminURL: adminURL, dashboardURL: dashboardURL, setupURL: setupURL})
		}()
	} else {
		close(readyDone)
	}

	select {
	case <-ctx.Done():
		log.Info("shutting down")
	case err = <-errs:
		log.Error("a listener failed; shutting down", "err", err)
	}
	dashboardReady.Store(false)
	stopReady()
	<-readyDone
	if s.stopSignals != nil {
		s.stopSignals() // a second signal ends the process at once
	}
	// A client that follows the live feed would hold a listener open until the
	// grace ran out.
	svc.StopEventStreams()
	if ui != nil {
		ui.StopStreams()
	}
	shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), shutdownGrace)
	defer cancel()
	for _, l := range ls {
		if serr := l.srv.Shutdown(shutdownCtx); serr != nil {
			log.Error("shutdown", "listener", l.name, "err", serr)
		}
	}
	// What the requests that just ended did reaches the store before it closes: their
	// events, and their spend.
	pipe.stop()
	stopMeter()
	<-meterDone
	if ferr := spend.Flush(shutdownCtx, s.now()); ferr != nil {
		log.Error("the last spend could not be saved", "err", ferr)
	}
	return err
}

// retentionReport logs what each retention pass deleted, or why it failed.
func retentionReport(log *slog.Logger) func(admin.PruneResult, error) {
	return func(r admin.PruneResult, err error) {
		switch {
		case err != nil:
			log.Error("retention could not prune; it tries again in an hour", "err", err)
		case r.Events+r.HourlyUsage+r.DeliveredAlerts > 0:
			log.Info("retention pruned", "events", r.Events, "hourly_usage", r.HourlyUsage, "delivered_alerts", r.DeliveredAlerts)
		}
	}
}

// listenTCP binds a TCP address. Tests replace it, to make an address busy.
var listenTCP = func(addr string) (net.Listener, error) { return net.Listen("tcp", addr) }

// listener is one bound listener and the server for it.
type listener struct {
	name string
	l    net.Listener
	srv  *http.Server
	tls  bool
}

// Preserve a configured DNS name for TLS and use the actual port for :0 listeners.
func (l *listener) localURL(configured string) string {
	host, _, _ := net.SplitHostPort(configured)
	boundHost, port, _ := net.SplitHostPort(l.l.Addr().String())
	if host == "" || net.ParseIP(host).IsUnspecified() {
		if net.ParseIP(boundHost).To4() == nil {
			host = "::1"
		} else {
			host = "127.0.0.1"
		}
	}
	scheme := "http"
	if l.tls {
		scheme = "https"
	}
	return scheme + "://" + net.JoinHostPort(host, port)
}

func (l *listener) serve() error {
	var err error
	if l.tls {
		err = l.srv.ServeTLS(l.l, "", "")
	} else {
		err = l.srv.Serve(l.l)
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return fmt.Errorf("%s listener: %w", l.name, err)
}

// listen binds all configured listeners, or closes them all on failure.
func listen(cfg Config, dash dashboardPlan, log *slog.Logger, proxyH, adminH http.Handler) ([]*listener, error) {
	proxy, err := newListener("proxy", cfg.ProxyListen, cfg.TLS.Proxy, proxyH, log)
	if err != nil {
		return nil, err
	}
	ls := []*listener{proxy}
	switch {
	case dash.shared:
		ls, err = appendDashboardListeners(ls, dash, adminH, log)
	default:
		var adm *listener
		adm, err = newListener("admin", cfg.AdminListen, cfg.TLS.Admin, adminH, log)
		if err == nil {
			ls = append(ls, adm)
		}
		if err == nil && dash.addr != "" {
			ls, err = appendDashboardListeners(ls, dash, http.NotFoundHandler(), log)
		}
	}
	if err != nil {
		for _, l := range ls {
			l.l.Close()
		}
		return nil, err
	}
	return ls, nil
}

// adminHandler serves the admin API and /metrics behind an admin token.
func adminHandler(svc *admin.Service, log *slog.Logger, metrics http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.Handle(adminapi.Prefix+"/", adminapi.Handler(svc, log))
	mux.Handle("GET /metrics", requireAdminToken(svc, log, metrics))
	mux.Handle("/", notYet("the admin listener"))
	return mux
}

// adminReadTimeout is how long the admin and dashboard listeners give a request,
// head and body, to arrive.
var adminReadTimeout = 30 * time.Second

func newListener(name, addr string, t ListenerTLS, h http.Handler, log *slog.Logger) (*listener, error) {
	var tc *tls.Config
	if t.enabled() {
		cert, err := tls.LoadX509KeyPair(t.CertFile, t.KeyFile)
		if err != nil {
			return nil, fmt.Errorf("tls.%s: %w", name, err)
		}
		tc = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	}
	var l net.Listener
	var err error
	shown := addr
	if path, ok := strings.CutPrefix(addr, unixPrefix); ok {
		l, err = listenUnix(path)
	} else {
		l, err = listenTCP(addr)
		if err == nil {
			shown = l.Addr().String()
		}
	}
	if err != nil {
		return nil, fmt.Errorf("%s listener on %s: %w", name, addr, err)
	}
	log.Info(name+" listening", "addr", shown, "tls", tc != nil)
	srv := &http.Server{
		Handler:           h,
		TLSConfig:         tc,
		ReadHeaderTimeout: 10 * time.Second,
		// A kept-alive connection that sends nothing is closed, and a head is held to
		// 64 KiB (net/http's default is 1 MiB). Neither is near what an SDK sends.
		IdleTimeout:    2 * time.Minute,
		MaxHeaderBytes: 64 << 10,
		ErrorLog:       slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	if name != "proxy" {
		// The proxy bounds its bodies itself, with a stall and a total time, because
		// they can be large. Here a request is a head and a form or a small JSON
		// document, and a stream's handler lifts the deadline for itself.
		srv.ReadTimeout = adminReadTimeout
	}
	return &listener{name: name, l: l, srv: srv, tls: tc != nil}, nil
}

// listenUnix binds a Unix socket that only this user can connect to. A
// socket left behind by a kman that did not stop cleanly is replaced;
// any other file at path is not.
func listenUnix(path string) (net.Listener, error) {
	if fi, err := os.Lstat(path); err == nil {
		if fi.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("%s exists and is not a socket", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	l, err := listenUnixPrivate(path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, fileMode); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

// notYet answers every request that nothing on the admin listener serves yet.
func notYet(what string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		fmt.Fprintf(w, "{\"error\":{\"code\":\"not_found\",\"message\":\"%s serves nothing here yet\"}}\n", what)
	})
}

// incidentKeyLabel is what the log calls the key of an incident: the name, or for
// a canary with none where it was planted, as the dashboard and the terminal
// client show it (admin.KeyLabel).
func incidentKeyLabel(tx *store.Tx, keyID string) (string, error) {
	var name, planted string
	switch k, err := tx.Key(keyID); {
	case err == nil:
		name = k.Name
	case !errors.Is(err, store.ErrNotFound):
		return "", err
	}
	switch c, err := tx.Canary(keyID); {
	case err == nil:
		planted = c.Planted
	case !errors.Is(err, store.ErrNotFound):
		return "", err
	}
	return admin.KeyLabel(name, planted, keyID), nil
}

// geoIPStatus says which GeoIP databases kman has, for the pages that show a
// country or an AS that is not there. A demo's stand-in places every address, so
// it has both.
func geoIPStatus(holder *geoip.Holder, stood bool) func() admin.GeoIP {
	return func() admin.GeoIP {
		if holder.HasCountries() || holder.HasASNs() {
			return admin.GeoIP{Country: holder.HasCountries(), ASN: holder.HasASNs()}
		}
		return admin.GeoIP{Country: stood, ASN: stood}
	}
}

type fallbackGeo struct {
	primary  *geoip.Holder
	fallback gateway.Geo
}

func (g fallbackGeo) Lookup(a netip.Addr) geoip.Info {
	if g.primary.HasCountries() || g.primary.HasASNs() {
		return g.primary.Lookup(a)
	}
	if g.fallback != nil {
		return g.fallback.Lookup(a)
	}
	return geoip.Info{}
}

func (g fallbackGeo) HasCountries() bool {
	return g.primary.HasCountries() || g.fallback != nil
}

type geoIPTracker struct {
	holder      *geoip.Holder
	stood       bool
	mu          sync.Mutex
	countryPath string
	asnPath     string
	updatedAt   *time.Time
}

func newGeoIPTracker(holder *geoip.Holder, countryPath, asnPath string, stood bool) *geoIPTracker {
	t := &geoIPTracker{
		holder:      holder,
		stood:       stood,
		countryPath: countryPath,
		asnPath:     asnPath,
	}
	t.updatedAt = earliestModTime(countryPath, asnPath)
	return t
}

func earliestModTime(paths ...string) *time.Time {
	var oldest time.Time
	for _, p := range paths {
		if p == "" {
			continue
		}
		if fi, err := os.Stat(p); err == nil {
			mt := fi.ModTime().UTC()
			if oldest.IsZero() || mt.Before(oldest) {
				oldest = mt
			}
		}
	}
	if oldest.IsZero() {
		return nil
	}
	return &oldest
}

func (g *geoIPTracker) status() admin.GeoIPStatus {
	g.mu.Lock()
	defer g.mu.Unlock()
	country := g.holder.HasCountries()
	asn := g.holder.HasASNs()
	if !country && !asn && g.stood {
		return admin.GeoIPStatus{Country: true, ASN: true}
	}
	var st admin.GeoIPStatus
	st.Country = country
	st.ASN = asn
	if country {
		st.CountryPath = g.countryPath
	}
	if asn {
		st.ASNPath = g.asnPath
	}
	if g.updatedAt != nil {
		ts := *g.updatedAt
		st.UpdatedAt = &ts
	}
	return st
}

func (g *geoIPTracker) updater(cfg Config, now func() time.Time) func(context.Context, string) (admin.GeoIPStatus, error) {
	return func(ctx context.Context, sourceOverride string) (admin.GeoIPStatus, error) {
		source := sourceOverride
		if source == "" {
			source = cfg.GeoIP.Source
		}
		if source == "" {
			source = defaultGeoIPSource
		}
		countryDest, asnDest := geoipTargets(cfg)
		client := &http.Client{Timeout: geoipTimeout}
		at := now().UTC()
		if err := downloadGeoIP(ctx, client, source, countryDest, asnDest, at); err != nil {
			return admin.GeoIPStatus{}, err
		}
		nextDB, err := geoip.Open(countryDest, asnDest)
		if err != nil {
			return admin.GeoIPStatus{}, err
		}
		if err := g.holder.Swap(nextDB); err != nil {
			_ = nextDB.Close()
			return admin.GeoIPStatus{}, err
		}
		countryMarker, asnMarker := geoipOnlineMarkers(cfg)
		if cfg.GeoIP.CountryDB == "" && countryMarker != "" {
			if err := os.WriteFile(countryMarker, []byte("online\n"), 0o600); err != nil {
				return admin.GeoIPStatus{}, err
			}
		}
		if cfg.GeoIP.ASNDB == "" && asnMarker != "" {
			if err := os.WriteFile(asnMarker, []byte("online\n"), 0o600); err != nil {
				return admin.GeoIPStatus{}, err
			}
		}
		g.mu.Lock()
		g.countryPath = countryDest
		g.asnPath = asnDest
		ts := at
		g.updatedAt = &ts
		g.mu.Unlock()
		return g.status(), nil
	}
}
