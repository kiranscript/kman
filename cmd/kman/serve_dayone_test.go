package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

// served is a kman serve running in this process on free loopback ports.
type served struct {
	home  rekeyHome
	proxy string // http://host:port
	admin string // http://host:port
	token string
	logs  *syncBuffer
	http  *http.Client
	stop  func()
}

// serveHome runs serve over a fresh install whose kman.yaml has extra appended,
// with s as the process. It stops when the test ends.
func serveHome(t *testing.T, s *sys, extra string, before func(rekeyHome)) *served {
	t.Helper()
	h := newRekeyHome(t, nil, nil)
	if before != nil {
		before(h)
	}
	cfgPath := filepath.Join(h.config, configFile)
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	yaml := strings.NewReplacer("proxy_listen: 127.0.0.1:8080", "proxy_listen: 127.0.0.1:0", "admin_listen: 127.0.0.1:8081", "admin_listen: 127.0.0.1:0").Replace(string(raw))
	if err := os.WriteFile(cfgPath, []byte(yaml+extra), 0o600); err != nil {
		t.Fatal(err)
	}
	var token string
	h.withService(t, vault.FileSource(h.keyFile()), func(ctx context.Context, svc *admin.Service) {
		created, err := svc.CreateAdminToken(ctx, admin.CreateAdminTokenRequest{Name: "tester"})
		if err != nil {
			t.Fatal(err)
		}
		token = created.Secret
	})

	var logs syncBuffer
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, s, slog.New(slog.NewTextHandler(&logs, nil)), h.config, vault.Options{AllowDebug: true})
	}()
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		if err := <-done; err != nil {
			t.Errorf("serve: %v\n%s", err, logs.String())
		}
	}
	t.Cleanup(stop)
	adminAddr := regexp.MustCompile(`msg="admin listening" addr=(\S+)`)
	proxyAddr := regexp.MustCompile(`msg="proxy listening" addr=(\S+)`)
	var am, pm []string
	for range 200 {
		out := logs.String()
		am = adminAddr.FindStringSubmatch(out)
		pm = proxyAddr.FindStringSubmatch(out)
		if am != nil && pm != nil && strings.Contains(out, `msg="kman is running"`) {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("serve returned early: %v\n%s", err, logs.String())
		case <-time.After(25 * time.Millisecond):
		}
	}
	if am == nil || pm == nil {
		t.Fatalf("serve never listened:\n%s", logs.String())
	}
	return &served{home: h, proxy: "http://" + pm[1], admin: "http://" + am[1], token: token, logs: &logs, http: &http.Client{Timeout: 5 * time.Second}, stop: stop}
}

func (sv *served) do(t *testing.T, method, path, body string) (int, string) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, _ := http.NewRequest(method, sv.admin+path, rd)
	req.Header.Set("Authorization", "Bearer "+sv.token)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := sv.http.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func (sv *served) get(t *testing.T, path string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", sv.admin+path, nil)
	req.Header.Set("Authorization", "Bearer "+sv.token)
	resp, err := sv.http.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

// updateStatus polls the admin API until ok says the status is what is wanted.
func (sv *served) updateStatus(t *testing.T, ok func(admin.UpdateStatus) bool) admin.UpdateStatus {
	t.Helper()
	var st admin.UpdateStatus
	for range 200 {
		code, body := sv.get(t, "/admin/v1/update")
		if code != 200 {
			t.Fatalf("GET /admin/v1/update: %d %s", code, body)
		}
		if err := json.Unmarshal([]byte(body), &st); err != nil {
			t.Fatal(err)
		}
		if ok(st) {
			return st
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("the update status never became what was wanted: %+v", st)
	return st
}

func TestServeMakesNoNetworkCallUnlessUpdateCheckIsOn(t *testing.T) {
	withVersion(t, "v0.1.0")
	rs := newReleasesServer(t, 200, latestV02)
	s, _, _ := testSys(t, nil)
	s.http = rs.client
	sv := serveHome(t, s, "", nil)

	st := sv.updateStatus(t, func(admin.UpdateStatus) bool { return true })
	if st.Enabled || st.Available {
		t.Errorf("update status with update_check off = %+v", st)
	}
	time.Sleep(300 * time.Millisecond) // a check that is going to happen has happened by now
	if n := rs.hits.Load(); n != 0 {
		t.Errorf("serve made %d requests to the releases API with update_check off (ADR 0008)", n)
	}
	if _, body := sv.get(t, "/metrics"); strings.Contains(body, "kman_update_available") {
		t.Error("/metrics has kman_update_available with update_check off")
	}
}

func TestServeWithUpdateCheckOnChecksAtStartupAndReportsItInTheStatusAndTheMetric(t *testing.T) {
	withVersion(t, "v0.1.0")
	rs := newReleasesServer(t, 200, latestV02)
	s, _, _ := testSys(t, nil)
	s.http = rs.client
	sv := serveHome(t, s, "update_check: true\n", nil)

	st := sv.updateStatus(t, func(st admin.UpdateStatus) bool { return st.Available })
	if !st.Enabled || st.Current != "v0.1.0" || st.Latest != "v0.2.0" || st.CheckedAt == nil {
		t.Errorf("update status = %+v", st)
	}
	if _, body := sv.get(t, "/metrics"); !regexp.MustCompile(`(?m)^kman_update_available 1$`).MatchString(body) {
		t.Errorf("/metrics lacks kman_update_available 1:\n%s", grepLines(body, "update"))
	}
	if n := rs.hits.Load(); n != 1 {
		t.Errorf("serve asked %d times at startup, want once", n)
	}
}

func grepLines(s, sub string) string {
	var out []string
	for _, l := range strings.Split(s, "\n") {
		if strings.Contains(l, sub) {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}

// seedEvents puts one event 60 days old and one a day old in the install.
func seedEvents(now time.Time) func(rekeyHome) {
	return func(h rekeyHome) {
		st, err := store.Open(context.Background(), store.Options{Dir: h.data, Now: now})
		if err != nil {
			panic(err)
		}
		defer st.Close()
		err = st.Do(context.Background(), func(tx *store.Tx) error {
			return tx.AddEvents([]store.EventRow{
				{Time: now.Add(-60 * 24 * time.Hour), Kind: "request", KeyID: "kkkk1111", Status: 200},
				{Time: now.Add(-24 * time.Hour), Kind: "request", KeyID: "kkkk1111", Status: 200},
			})
		})
		if err != nil {
			panic(err)
		}
	}
}

func eventCount(t *testing.T, h rekeyHome, now time.Time) int {
	t.Helper()
	st, err := store.Open(t.Context(), store.Options{Dir: h.data, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var n int
	if err := st.Do(t.Context(), func(tx *store.Tx) error {
		es, err := tx.EventsSince(time.Time{})
		n = len(es)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestServePrunesToTheDefaultRetentionAtStartupAndKeepEverythingDoesNot(t *testing.T) {
	for name, tc := range map[string]struct {
		extra string
		want  int
	}{
		"the default":     {"", 1},
		"keep_everything": {"retention: keep_everything\n", 2},
	} {
		t.Run(name, func(t *testing.T) {
			s, _, _ := testSys(t, nil)
			sv := serveHome(t, s, tc.extra, seedEvents(s.now()))
			var code int
			var body string
			for range 200 { // retention runs at startup, soon after the listeners are up
				code, body = sv.get(t, "/admin/v1/audit?limit=1000")
				if tc.want == 2 || strings.Contains(body, "system:retention") {
					break
				}
				time.Sleep(25 * time.Millisecond)
			}
			if code != 200 {
				t.Fatalf("audit: %d", code)
			}
			if got := strings.Contains(body, "system:retention"); got != (tc.want == 1) {
				t.Errorf("a retention entry in the audit log = %v, want %v", got, tc.want == 1)
			}
			time.Sleep(200 * time.Millisecond) // a pass that is going to run has run
			if n := eventCount(t, sv.home, s.now()); n != tc.want {
				t.Errorf("%d events left, want %d", n, tc.want)
			}
		})
	}
}

func TestServeLiveUpdateCheckToggleStartsAndStopsChecksWithoutRestart(t *testing.T) {
	withVersion(t, "v0.1.0")
	rs := newReleasesServer(t, 200, latestV02)
	s, _, _ := testSys(t, nil)
	s.http = rs.client
	sv := serveHome(t, s, "", nil)

	if st := sv.updateStatus(t, func(admin.UpdateStatus) bool { return true }); st.Enabled {
		t.Fatalf("initial update status = %+v, want disabled", st)
	}
	if code, body := sv.do(t, "PATCH", "/admin/v1/settings", `{"update_check":true}`); code != 200 {
		t.Fatalf("PATCH update_check=true: %d %s", code, body)
	}
	st := sv.updateStatus(t, func(st admin.UpdateStatus) bool { return st.Enabled && st.Available })
	if st.Latest != "v0.2.0" || st.CheckedAt == nil {
		t.Errorf("after enabling live: %+v", st)
	}
	if _, body := sv.get(t, "/metrics"); !regexp.MustCompile(`(?m)^kman_update_available 1$`).MatchString(body) {
		t.Errorf("/metrics lacks kman_update_available 1 after enabling live:\n%s", grepLines(body, "update"))
	}

	if code, body := sv.do(t, "PATCH", "/admin/v1/settings", `{"update_check":false}`); code != 200 {
		t.Fatalf("PATCH update_check=false: %d %s", code, body)
	}
	st = sv.updateStatus(t, func(st admin.UpdateStatus) bool { return !st.Enabled })
	if st.Available {
		t.Errorf("after disabling live: %+v", st)
	}
	if _, body := sv.get(t, "/metrics"); strings.Contains(body, "kman_update_available") {
		t.Errorf("/metrics still has kman_update_available after disabling live:\n%s", grepLines(body, "update"))
	}
}

func TestServeLiveRetentionTogglePrunesImmediatelyWhenSwitchedToDefault(t *testing.T) {
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "retention: keep_everything\n", seedEvents(s.now()))
	time.Sleep(200 * time.Millisecond)
	if n := eventCount(t, sv.home, s.now()); n != 2 {
		t.Fatalf("%d events initially with keep_everything, want 2", n)
	}

	if code, body := sv.do(t, "PATCH", "/admin/v1/settings", `{"retention":"default"}`); code != 200 {
		t.Fatalf("PATCH retention=default: %d %s", code, body)
	}
	var body string
	for range 200 {
		_, body = sv.get(t, "/admin/v1/audit?limit=1000")
		if strings.Contains(body, "system:retention") {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !strings.Contains(body, "system:retention") {
		t.Fatalf("switching retention to default did not trigger retention pass")
	}
	if n := eventCount(t, sv.home, s.now()); n != 1 {
		t.Errorf("%d events left after switching retention live, want 1", n)
	}
}

func TestServeLiveTrustedProxiesApplyToProxyAndDashboardWithoutRestart(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte(`{"ok":true}`))
	}))
	defer up.Close()
	upURL, _ := url.Parse(up.URL)
	upHost, upPortStr, _ := net.SplitHostPort(upURL.Host)
	upPort, _ := strconv.Atoi(upPortStr)

	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "", nil)

	// Add an HTTP upstream pointing to our local test upstream and a CIDR-locked virtual key.
	code, body := sv.do(t, "POST", "/admin/v1/upstreams",
		`{"name":"local","profile":"openai","host":"`+upHost+`","port":`+strconv.Itoa(upPort)+`,"tls":false,"path_allowlist":["* /**"]}`)
	if code != 201 {
		t.Fatalf("add upstream: %d %s", code, body)
	}
	if code, body := sv.do(t, "POST", "/admin/v1/credentials", `{"upstream":"local","name":"c","secret":"sk-test-1234"}`); code != 201 {
		t.Fatalf("add credential: %d %s", code, body)
	}
	code, body = sv.do(t, "POST", "/admin/v1/keys", `{"name":"locked","upstream":"local","policy":{"allowed_cidrs":["203.0.113.0/24"]}}`)
	if code != 201 {
		t.Fatalf("create key: %d %s", code, body)
	}
	var created admin.CreatedKey
	if err := json.Unmarshal([]byte(body), &created); err != nil {
		t.Fatal(err)
	}

	proxyReq := func() int {
		req, _ := http.NewRequest("GET", sv.proxy+"/v1/models", nil)
		req.Header.Set("Authorization", "Bearer "+string(created.Secret))
		req.Header.Set("X-Forwarded-For", "203.0.113.7")
		resp, err := sv.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if got := proxyReq(); got != http.StatusForbidden {
		t.Fatalf("before trusted_proxies: proxy status = %d, want 403", got)
	}
	if code, body := sv.do(t, "PATCH", "/admin/v1/settings", `{"trusted_proxies":["127.0.0.1"]}`); code != 200 {
		t.Fatalf("PATCH trusted_proxies: %d %s", code, body)
	}
	if got := proxyReq(); got != http.StatusOK {
		t.Fatalf("after trusted_proxies update: proxy status = %d, want 200", got)
	}

	// Verify dashboard_trusted_proxies updates live without restart as well.
	_, dashPort, _ := net.SplitHostPort(strings.TrimPrefix(sv.admin, "http://"))
	dashHost := "kman.localhost:" + dashPort
	setupRe := regexp.MustCompile(`msg="dashboard setup required" url=http://kman\.localhost:\d+/ui/setup/(\S+)`)
	var setupMatch []string
	for range 200 {
		setupMatch = setupRe.FindStringSubmatch(sv.logs.String())
		if setupMatch != nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if setupMatch == nil {
		t.Fatalf("did not emit setup URL:\n%s", sv.logs.String())
	}
	const dashPW = "trusted-proxies-operator-pw"
	dashPost := func(path, payload string) {
		t.Helper()
		req, _ := http.NewRequest("POST", sv.admin+path, strings.NewReader(payload))
		req.Host = dashHost
		req.Header.Set("Origin", "http://"+dashHost)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Forwarded-For", "198.51.100.2")
		resp, err := sv.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("POST %s = %d %s", path, resp.StatusCode, b)
		}
	}
	dashPost("/ui/api/auth/setup/"+setupMatch[1], `{"password":"`+dashPW+`"}`)
	dashPost("/ui/api/auth/login", `{"password":"`+dashPW+`"}`)
	if code, body := sv.do(t, "PATCH", "/admin/v1/settings", `{"dashboard_trusted_proxies":["127.0.0.1"]}`); code != 200 {
		t.Fatalf("PATCH dashboard_trusted_proxies: %d %s", code, body)
	}
	dashPost("/ui/api/auth/login", `{"password":"`+dashPW+`"}`)

	_, auditBody := sv.get(t, "/admin/v1/audit?action=dashboard.password_login&limit=10")
	var page admin.AuditPage
	if err := json.Unmarshal([]byte(auditBody), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Entries) != 2 || page.Entries[0].ClientIP != "127.0.0.1" || page.Entries[1].ClientIP != "198.51.100.2" {
		t.Errorf("dashboard password_login client_ips = %+v, want [127.0.0.1, 198.51.100.2]", page.Entries)
	}
}

func TestServePersistsRuntimeSettingsAcrossRestartOverridingStaticConfig(t *testing.T) {
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "retention: keep_everything\nupdate_check: false\ntrusted_proxies:\n  - 10.0.0.0/8\n", nil)

	var st admin.Settings
	code, body := sv.do(t, "GET", "/admin/v1/settings", "")
	if code != 200 || json.Unmarshal([]byte(body), &st) != nil {
		t.Fatalf("GET settings: %d %s", code, body)
	}
	if st.Retention != admin.RetentionKeepEverything || len(st.TrustedProxies) != 1 || st.TrustedProxies[0] != "10.0.0.0/8" {
		t.Fatalf("initial settings from kman.yaml fallback = %+v", st)
	}

	if code, body := sv.do(t, "PATCH", "/admin/v1/settings", `{"retention":"default","trusted_proxies":["127.0.0.1"]}`); code != 200 {
		t.Fatalf("PATCH settings: %d %s", code, body)
	}
	// Stop serve without touching kman.yaml, and start serve again on the same config+data dir.
	sv.stop()

	var logs syncBuffer
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, s, slog.New(slog.NewTextHandler(&logs, nil)), sv.home.config, vault.Options{AllowDebug: true})
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	addrRe := regexp.MustCompile(`msg="admin listening" addr=(\S+)`)
	var m []string
	for range 200 {
		if m = addrRe.FindStringSubmatch(logs.String()); m != nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if m == nil {
		t.Fatalf("restarted serve never listened:\n%s", logs.String())
	}
	sv2 := &served{home: sv.home, admin: "http://" + m[1], token: sv.token, http: sv.http}
	code, body = sv2.do(t, "GET", "/admin/v1/settings", "")
	if code != 200 || json.Unmarshal([]byte(body), &st) != nil {
		t.Fatalf("GET settings after restart: %d %s", code, body)
	}
	if st.Retention != admin.RetentionDefault || len(st.TrustedProxies) != 1 || st.TrustedProxies[0] != "127.0.0.1" {
		t.Errorf("settings after restart = %+v, want SQLite values overriding kman.yaml", st)
	}
}
