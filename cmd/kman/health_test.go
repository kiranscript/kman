package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// healthFixture is a proxy handler behind the health routes, with checks the
// test sets.
type healthFixture struct {
	h          http.Handler
	forwarded  []string
	keyLoaded  bool
	storeErr   error
	storePings int
	refusing   bool
	now        time.Time
}

func newHealthFixture() *healthFixture {
	f := &healthFixture{keyLoaded: true, now: time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)}
	proxy := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.forwarded = append(f.forwarded, r.URL.Path)
		w.WriteHeader(http.StatusTeapot)
	})
	f.h = withHealth(proxy, &readiness{
		masterKey: func() bool { return f.keyLoaded },
		store: func(context.Context) error {
			f.storePings++
			return f.storeErr
		},
		spendRefused: func(time.Time) bool { return f.refusing },
		now:          func() time.Time { return f.now },
		log:          slog.New(slog.DiscardHandler),
	})
	return f
}

func (f *healthFixture) call(t *testing.T, method, path string) (int, http.Header, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	b, _ := io.ReadAll(rec.Result().Body)
	return rec.Code, rec.Header(), string(b)
}

type readyBody struct {
	Status string            `json:"status"`
	Checks map[string]string `json:"checks"`
}

func decodeReady(t *testing.T, body string) readyBody {
	t.Helper()
	var b readyBody
	if err := json.Unmarshal([]byte(body), &b); err != nil {
		t.Fatalf("readyz body %q: %v", body, err)
	}
	return b
}

func TestHealthzAnswersOnTheProxyListenerWithoutReachingTheGateway(t *testing.T) {
	f := newHealthFixture()
	code, hdr, body := f.call(t, "GET", "/kman/healthz")
	if code != 200 || strings.TrimSpace(body) != `{"status":"ok"}` {
		t.Errorf("GET /kman/healthz = %d %q", code, body)
	}
	if hdr.Get("Cache-Control") != "no-store" || hdr.Get("Content-Type") != "application/json" {
		t.Errorf("headers = %v", hdr)
	}
	if len(f.forwarded) != 0 {
		t.Errorf("the gateway saw %v", f.forwarded)
	}
}

func TestEveryOtherPathStillReachesTheGateway(t *testing.T) {
	f := newHealthFixture()
	for _, p := range []string{"/v1/chat/completions", "/healthz", "/readyz", "/kman/healthz/x", "/kman/"} {
		if code, _, _ := f.call(t, "POST", p); code != http.StatusTeapot {
			t.Errorf("POST %s = %d, want the gateway's answer", p, code)
		}
	}
	if len(f.forwarded) != 5 {
		t.Errorf("forwarded %v", f.forwarded)
	}
}

func TestReadyzIsReadyWhenTheKeyIsLoadedTheStoreTakesWritesAndSpendIsFlushing(t *testing.T) {
	f := newHealthFixture()
	code, _, body := f.call(t, "GET", "/kman/readyz")
	if code != 200 {
		t.Fatalf("GET /kman/readyz = %d %s", code, body)
	}
	got := decodeReady(t, body)
	want := readyBody{Status: "ready", Checks: map[string]string{"master_key": "ok", "store": "ok", "spend_flush": "ok"}}
	if got.Status != want.Status || len(got.Checks) != 3 ||
		got.Checks["master_key"] != "ok" || got.Checks["store"] != "ok" || got.Checks["spend_flush"] != "ok" {
		t.Errorf("readyz = %+v, want %+v", got, want)
	}
}

func TestReadyzIsNotReadyWhenAnyCheckFailsAndNamesOnlyTheCheck(t *testing.T) {
	cases := []struct {
		name   string
		break_ func(*healthFixture)
		check  string
	}{
		{"master key", func(f *healthFixture) { f.keyLoaded = false }, "master_key"},
		{"store", func(f *healthFixture) { f.storeErr = errors.New("open /var/lib/kman/kman.db: disk I/O error") }, "store"},
		{"spend flush", func(f *healthFixture) { f.refusing = true }, "spend_flush"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newHealthFixture()
			c.break_(f)
			code, _, body := f.call(t, "GET", "/kman/readyz")
			if code != http.StatusServiceUnavailable {
				t.Errorf("GET /kman/readyz = %d, want 503", code)
			}
			got := decodeReady(t, body)
			if got.Status != "not_ready" || got.Checks[c.check] != "failing" {
				t.Errorf("readyz = %+v, want not_ready with %s failing", got, c.check)
			}
			for name, v := range got.Checks {
				if name != c.check && v != "ok" {
					t.Errorf("check %s = %q, want ok", name, v)
				}
			}
			if strings.Contains(body, "/var/lib") || strings.Contains(body, "I/O") {
				t.Errorf("readyz leaks the error: %s", body)
			}
		})
	}
}

func TestReadyzProbesTheStoreAtMostOnceASecond(t *testing.T) {
	f := newHealthFixture()
	for range 5 {
		f.call(t, "GET", "/kman/readyz")
	}
	if f.storePings != 1 {
		t.Errorf("5 probes in the same second pinged the store %d times, want 1", f.storePings)
	}
	f.storeErr = errors.New("gone")
	f.now = f.now.Add(time.Second)
	if code, _, _ := f.call(t, "GET", "/kman/readyz"); code != http.StatusServiceUnavailable {
		t.Errorf("a second later readyz = %d, want 503 from a fresh probe", code)
	}
	if f.storePings != 2 {
		t.Errorf("store pings = %d, want 2", f.storePings)
	}
}

func TestHealthRoutesTakeOnlyGetAndHead(t *testing.T) {
	f := newHealthFixture()
	for _, p := range []string{"/kman/healthz", "/kman/readyz"} {
		if code, _, body := f.call(t, "HEAD", p); code != 200 || body != "" {
			t.Errorf("HEAD %s = %d %q", p, code, body)
		}
		code, hdr, _ := f.call(t, "POST", p)
		if code != http.StatusMethodNotAllowed || hdr.Get("Allow") != "GET, HEAD" {
			t.Errorf("POST %s = %d Allow=%q", p, code, hdr.Get("Allow"))
		}
	}
	if len(f.forwarded) != 0 {
		t.Errorf("the gateway saw %v", f.forwarded)
	}
}

func TestServeAnswersHealthAndReadinessOnTheProxyListener(t *testing.T) {
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "", nil)
	for path, want := range map[string]string{
		"/kman/healthz": `{"status":"ok"}`,
		"/kman/readyz":  `{"status":"ready","checks":{"master_key":"ok","store":"ok","spend_flush":"ok"}}`,
	} {
		resp, err := sv.http.Get(sv.proxy + path)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || strings.TrimSpace(string(b)) != want {
			t.Errorf("GET %s = %d %s, want 200 %s", path, resp.StatusCode, b, want)
		}
	}
	// The admin listener does not serve them: it is the proxy's listener that
	// apps depend on.
	if code, _ := sv.get(t, "/kman/readyz"); code != http.StatusNotFound {
		t.Errorf("admin listener GET /kman/readyz = %d, want 404", code)
	}
}

// pointConfigAt rewrites the install's proxy_listen to addr, which serve, having
// read kman.yaml once, does not notice.
func pointConfigAt(t *testing.T, configDir, addr string) {
	t.Helper()
	p := filepath.Join(configDir, configFile)
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	out := regexp.MustCompile(`(?m)^proxy_listen: .*$`).ReplaceAllString(string(raw), "proxy_listen: "+addr)
	if err := os.WriteFile(p, []byte(out), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestHealthcheckFindsTheProxyInKmanYAMLAndExitsZeroWhenReady(t *testing.T) {
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "", nil)
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(sv.proxy, "http://"))
	// An unspecified address is dialled on loopback, as in the container.
	pointConfigAt(t, sv.home.config, "0.0.0.0:"+port)

	hs, stdout, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"healthcheck", "--config-dir", sv.home.config}, hs); code != 0 {
		t.Fatalf("kman healthcheck = %d\nstdout: %s\nstderr: %s", code, stdout, stderr)
	}
	if got := strings.TrimSpace(stdout.String()); got != "ready" {
		t.Errorf("stdout = %q, want ready", got)
	}
	if code := run(t.Context(), []string{"healthcheck", "--config-dir", sv.home.config, "--live"}, hs); code != 0 {
		t.Errorf("kman healthcheck --live = %d: %s", code, stderr)
	}
}

func TestHealthcheckExitsOneWhenNotReadyOrUnreachable(t *testing.T) {
	notReady := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, `{"status":"not_ready","checks":{"master_key":"ok","store":"failing","spend_flush":"ok"}}`+"\n")
	}))
	defer notReady.Close()
	s, _, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"healthcheck", "--url", notReady.URL + "/kman/readyz"}, s); code != 1 {
		t.Errorf("kman healthcheck against a 503 = %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), `"store":"failing"`) {
		t.Errorf("stderr does not say which check failed: %s", stderr)
	}

	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	s, _, stderr = testSys(t, nil)
	if code := run(t.Context(), []string{"healthcheck", "--url", closed.URL + "/kman/readyz"}, s); code != 1 {
		t.Errorf("kman healthcheck against nothing = %d, want 1", code)
	}
	if stderr.String() == "" {
		t.Error("an unreachable kman printed nothing")
	}
}

func TestHealthcheckWithNoConfigAndNoURLSaysWhatToPass(t *testing.T) {
	s, _, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"healthcheck", "--config-dir", t.TempDir()}, s); code != 1 {
		t.Errorf("exit = %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "--url") {
		t.Errorf("stderr does not mention --url: %s", stderr)
	}
}
