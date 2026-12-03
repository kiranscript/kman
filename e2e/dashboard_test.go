package e2e_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/network"
	cdpruntime "github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

func awaitPromise(p *cdpruntime.EvaluateParams) { p.AwaitPromise = new(true) }

// browserNamed says whether the browser gate runs here.
func browserNamed() bool {
	return runtime.GOOS == "linux" && os.Getenv("KMAN_E2E_BROWSER") != ""
}

// browserOrSkip skips the test where the browser gate does not run.
func browserOrSkip(t *testing.T) {
	t.Helper()
	if !browserNamed() {
		t.Skip("set KMAN_E2E_BROWSER to the Chromium executable to run the Linux browser gate")
	}
}

func dashboardBrowser(t *testing.T, extra ...chromedp.ExecAllocatorOption) context.Context {
	t.Helper()
	return dashboardBrowserFor(t, 30*time.Second, extra...)
}

// dashboardBrowserFor is dashboardBrowser for a test whose steps take limit in
// all: each change waits a second for its page to settle.
func dashboardBrowserFor(t *testing.T, limit time.Duration, extra ...chromedp.ExecAllocatorOption) context.Context {
	t.Helper()
	browserOrSkip(t)
	binary, err := exec.LookPath(os.Getenv("KMAN_E2E_BROWSER"))
	if err != nil {
		t.Fatal(err)
	}
	// A width the dashboard is designed for. In the default window, 780 by 380,
	// a toast can lie over a button scrolled into view and take its click.
	opts := append(chromedp.DefaultExecAllocatorOptions[:],
		chromedp.ExecPath(binary), chromedp.Flag("no-proxy-server", true), chromedp.WindowSize(1440, 900))
	opts = append(opts, extra...)
	a, release := chromedp.NewExecAllocator(t.Context(), opts...)
	c, closeBrowser := chromedp.NewContext(a)
	ctx, cancel := context.WithTimeout(c, limit)
	t.Cleanup(func() { cancel(); closeBrowser(); release() })
	return ctx
}

func browserRun(t *testing.T, ctx context.Context, tasks ...chromedp.Action[chromedp.Void]) {
	t.Helper()
	if err := chromedp.Do(ctx, tasks...); err != nil {
		t.Fatal(err)
	}
}

func browserResult[T any](t *testing.T, ctx context.Context, action chromedp.Action[T]) T {
	t.Helper()
	value, err := chromedp.Run(ctx, action)
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func dashboardLink(t *testing.T, h *home) *url.URL {
	t.Helper()
	out, _ := h.mustRun(t, "dashboard", "--print-link")
	link, _, _ := strings.Cut(out, "\n")
	u, err := url.Parse(link)
	if err != nil || u.Hostname() != "kman.localhost" || !strings.HasPrefix(u.Path, "/ui/login/") {
		t.Fatal("kman dashboard did not print the default dashboard sign-in link")
	}
	return u
}

func signInBrowser(t *testing.T, ctx context.Context, link *url.URL) {
	t.Helper()
	browserRun(t, ctx,
		chromedp.Navigate(link.String()),
		chromedp.WaitVisible(chromedp.CSS(`button[type=submit]`)),
		chromedp.Click(chromedp.CSS(`button[type=submit]`)),
		chromedp.WaitVisible(chromedp.CSS("main#pane")))
}

func browserCookie(t *testing.T, ctx context.Context, origin string) *network.Cookie {
	t.Helper()
	result, err := chromedp.Call(ctx, network.GetCookies, network.GetCookiesParams{URLs: []string{origin}})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range result.Cookies {
		if strings.HasPrefix(c.Name, "kman_session_") {
			return c
		}
	}
	t.Fatal("no dashboard cookie in browser")
	return nil
}

func TestDashboardBrowserSignIn(t *testing.T) {
	ctx := dashboardBrowser(t)
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	link := dashboardLink(t, h)
	origin := link.Scheme + "://" + link.Host
	signInBrowser(t, ctx, link)
	cookie := browserCookie(t, ctx, origin)
	browserRun(t, ctx,
		// A change waits a second after the page appears.
		chromedp.WaitReady(chromedp.CSS(`html[data-settled]`)),
		chromedp.Click(chromedp.CSS(`form[action="/ui/logout"] button`)),
		chromedp.WaitVisible(chromedp.CSS("details")))
	status, _, ended := dashboardRequest(t, s.admin, link.Host, "GET", "/ui/", cookie.Name+"="+cookie.Value)
	if status != 401 || ended != "ended" {
		t.Errorf("old browser cookie: status %d, session %q", status, ended)
	}
}

func TestCrossSiteDeepLinkKeepsTheSession(t *testing.T) {
	ctx := dashboardBrowser(t)
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	link := dashboardLink(t, h)
	origin := link.Scheme + "://" + link.Host
	signInBrowser(t, ctx, link)
	before := browserCookie(t, ctx, origin)
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<a id="deep" href="%s/ui/unknown">Open dashboard</a>`, origin)
	}))
	t.Cleanup(other.Close)
	if _, err := chromedp.Call(ctx, network.Enable, network.EnableParams{}); err != nil {
		t.Fatal(err)
	}
	deep := origin + "/ui/unknown"
	responses := chromedp.Events(ctx, network.ResponseReceived)
	browserRun(t, ctx, chromedp.Navigate(other.URL), chromedp.Click(chromedp.ID("deep")),
		chromedp.WaitVisible(chromedp.CSS(`a[href="/ui/"]`)))
	var statuses []int64
	for ev, err := range responses {
		if err != nil {
			t.Fatal(err)
		}
		if ev.Response.URL == deep {
			statuses = append(statuses, ev.Response.Status)
			if ev.Response.Status == http.StatusNotFound {
				break
			}
		}
	}
	if len(statuses) != 2 || statuses[0] != http.StatusOK || statuses[1] != http.StatusNotFound {
		t.Errorf("deep link responses = %v, want the reload page then the signed-in missing page", statuses)
	}
	if current := browserResult(t, ctx, chromedp.Location()); current != deep {
		t.Errorf("deep navigation ended on %q, want %q", current, deep)
	}
	if after := browserCookie(t, ctx, origin); after.Value != before.Value {
		t.Error("cross-site navigation changed the dashboard session")
	}
}

// A TLS proxy's plain HTTP backend serves the paste form to whoever asks it
// with the dashboard's Host. A token typed there must still leave over HTTPS.
func TestPlainHTTPNeverCarriesThePastedAdminToken(t *testing.T) {
	browserOrSkip(t)
	h := installed(t)
	h.appendConfig(t, "dashboard:\n  url: https://dashboard.example\n")
	s := h.serve(t)
	token := h.savedToken(t)
	var mu sync.Mutex
	var plain []string
	secure := make(chan string, 16)
	backend := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(&url.URL{Scheme: "http", Host: s.admin})
		r.Out.Host = r.In.Host
	}}
	// record returns the whole request as it arrived, and then forwards it.
	record := func(seen func(string)) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, err := httputil.DumpRequest(r, true)
			if err != nil {
				t.Error(err)
			}
			seen(string(raw))
			backend.ServeHTTP(w, r)
		})
	}
	cleartext := httptest.NewServer(record(func(raw string) {
		mu.Lock()
		defer mu.Unlock()
		plain = append(plain, raw)
	}))
	t.Cleanup(cleartext.Close)
	encrypted := httptest.NewTLSServer(record(func(raw string) {
		if strings.HasPrefix(raw, "POST /ui/login ") {
			secure <- raw
		}
	}))
	t.Cleanup(encrypted.Close)

	ctx := dashboardBrowser(t,
		chromedp.Flag("host-resolver-rules", "MAP dashboard.example:80 "+cleartext.Listener.Addr().String()+
			", MAP dashboard.example:443 "+encrypted.Listener.Addr().String()),
		chromedp.Flag("ignore-certificate-errors", true),
		// The test needs the page over plain HTTP, as an old link would open it.
		chromedp.Flag("disable-features", "HttpsUpgrades,HttpsFirstBalancedModeAutoEnable"))
	browserRun(t, ctx,
		chromedp.Navigate("http://dashboard.example/ui/login"),
		chromedp.Click(chromedp.CSS("summary")),
		chromedp.SendKeys(chromedp.ID("token"), token),
		chromedp.Click(chromedp.CSS(`details button[type=submit]`)))
	select {
	case raw := <-secure:
		if !strings.Contains(raw, token) {
			t.Error("the HTTPS sign-in did not carry the token typed")
		}
	case <-ctx.Done():
		t.Error("the paste form did not post over HTTPS")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(plain) == 0 {
		t.Fatal("the form was never loaded over plain HTTP")
	}
	for _, raw := range plain {
		if strings.Contains(raw, token) || strings.HasPrefix(raw, "POST ") {
			line, _, _ := strings.Cut(raw, "\r\n")
			t.Errorf("sent over plain HTTP: %s", line)
		}
	}
}

// priorDashboard holds an address while kman is down, then gives it back.
func priorDashboard(t *testing.T, h *home, handler http.Handler) (*http.Server, string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(l.Addr().String())
	h.editConfig(t, "admin_listen: 127.0.0.1:0", "admin_listen: "+l.Addr().String())
	s := &http.Server{Handler: handler}
	go s.Serve(l)
	t.Cleanup(func() { s.Close() })
	return s, "http://kman.localhost:" + port
}

func TestSignInClearsTheBrowsersCacheAndStorage(t *testing.T) {
	ctx := dashboardBrowser(t)
	h := installed(t)
	previous, origin := priorDashboard(t, h, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/cached.txt" {
			w.Header().Set("Cache-Control", "public, max-age=86400")
			io.WriteString(w, "previous server")
			return
		}
		io.WriteString(w, "previous origin")
	}))
	browserRun(t, ctx, chromedp.Navigate(origin+"/fixture"))
	primed := browserResult(t, ctx, chromedp.Evaluate[string](
		`(async () => {localStorage.setItem("planted", "previous server"); return (await fetch("/cached.txt")).text();})()`,
		awaitPromise))
	if primed != "previous server" {
		t.Fatal("could not prime browser cache")
	}
	if err := previous.Close(); err != nil {
		t.Fatal(err)
	}
	s := h.serve(t)
	h.login(t, s)
	link := dashboardLink(t, h)
	// The cached resource remains usable before any sign-in response clears it.
	primed = browserResult(t, ctx, chromedp.Evaluate[string](`fetch("/cached.txt", {cache: "force-cache"}).then(r => r.text())`, awaitPromise))
	if primed != "previous server" {
		t.Fatal("browser did not retain the cached response before sign-in")
	}
	signInBrowser(t, ctx, link)
	cleared := browserResult(t, ctx, chromedp.Evaluate[bool](
		`(async () => localStorage.getItem("planted") === null && (await fetch("/cached.txt", {cache: "force-cache"})).status === 404)()`,
		awaitPromise))
	if !cleared {
		t.Error("sign-in left data from the previous server in browser cache or storage")
	}
}

func TestAServiceWorkerCheckGetsOneThatUnregisters(t *testing.T) {
	ctx := dashboardBrowser(t)
	h := installed(t)
	previous, origin := priorDashboard(t, h, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/old-worker.js" {
			w.Header().Set("Content-Type", "text/javascript")
			io.WriteString(w, `self.addEventListener("install", () => self.skipWaiting());`)
			return
		}
		io.WriteString(w, "previous origin")
	}))
	browserRun(t, ctx, chromedp.Navigate(origin+"/fixture"))
	ready := browserResult(t, ctx, chromedp.Evaluate[bool](
		`navigator.serviceWorker.register("/old-worker.js").then(() => navigator.serviceWorker.ready).then(() => true)`,
		awaitPromise))
	if !ready {
		t.Fatal("could not install the previous worker")
	}
	if err := previous.Close(); err != nil {
		t.Fatal(err)
	}
	h.serve(t)
	// A request outside /ui/ has no Clear-Site-Data header that could make this pass.
	ready = browserResult(t, ctx, chromedp.Evaluate[bool](
		`navigator.serviceWorker.getRegistration().then(reg => reg ? reg.update().then(() => true) : false)`,
		awaitPromise))
	if !ready {
		t.Fatal("old worker disappeared without checking its script")
	}
	browserResult(t, ctx, chromedp.Poll[bool](`navigator.serviceWorker.getRegistrations().then(regs => regs.length === 0)`))
	browserRun(t, ctx, chromedp.Reload())
	registrations := browserResult(t, ctx, chromedp.Evaluate[int](`navigator.serviceWorker.getRegistrations().then(regs => regs.length)`, awaitPromise))
	if registrations != 0 {
		t.Error("the old worker still registers for the origin")
	}
}

func TestMetricsRefusesTheDashboardCookie(t *testing.T) {
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	link := dashboardLink(t, h)
	status, cookie, _ := dashboardRequest(t, s.admin, link.Host, "POST", link.RequestURI(), "")
	if status != 303 || cookie == "" {
		t.Fatal("the dashboard did not issue a session")
	}
	cookie, _, _ = strings.Cut(cookie, ";")
	status, _, _ = dashboardRequest(t, s.admin, link.Host, "GET", "/metrics", cookie)
	if status != 401 {
		t.Errorf("/metrics accepted a dashboard cookie: status %d", status)
	}
}

func dashboardRequest(t *testing.T, addr, host, method, path, cookie string, headers ...http.Header) (int, string, string) {
	t.Helper()
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r, err := http.NewRequest(method, "http://"+addr+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Host = host
	r.Header.Set("Cookie", cookie)
	for _, header := range headers {
		for k, values := range header {
			r.Header[k] = values
		}
	}
	resp, err := client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	return resp.StatusCode, resp.Header.Get("Set-Cookie"), resp.Header.Get("Kman-Session")
}

func TestDashboardUsesASeparateListenerWithUnixAdmin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a Unix socket")
	}
	h := installed(t)
	socket := "unix:" + shortUnixSocketPath(t)
	h.editConfig(t, "admin_listen: 127.0.0.1:0", "admin_listen: "+socket)
	h.appendConfig(t, "dashboard_listen: 127.0.0.1:0\n")
	h.serve(t)
	h = h.with("KMAN_ADMIN_URL=" + socket)
	link := dashboardLink(t, h)
	_, port, _ := net.SplitHostPort(link.Host)
	dashboardAddr := net.JoinHostPort("127.0.0.1", port)
	status, cookie, _ := dashboardRequest(t, dashboardAddr, link.Host, "POST", link.RequestURI(), "")
	if status != 303 || cookie == "" {
		t.Fatalf("separate dashboard listener sign-in: %d", status)
	}
	status, _, _ = dashboardRequest(t, dashboardAddr, link.Host, "GET", "/admin/v1/openapi.json", "")
	if status != 404 {
		t.Errorf("dashboard listener serves the admin API: %d", status)
	}
	if status := get(t, socket, "/ui/login"); status != 404 {
		t.Errorf("Unix socket serves the dashboard: %d", status)
	}
}

func TestDashboardDisabledKeepsTheAdminAPIAvailable(t *testing.T) {
	for _, setting := range []string{"dashboard: false\n", "dashboard:\n  url: http://not-loopback.example\n"} {
		h := installed(t)
		h.appendConfig(t, setting)
		s := h.serve(t)
		h.login(t, s)
		_, stderr, code := h.run(t, "dashboard", "--print-link")
		if code != 1 || !strings.Contains(stderr, "the dashboard is not served") {
			t.Errorf("disabled dashboard: exit %d, %q", code, stderr)
		}
		_, port, _ := net.SplitHostPort(s.admin)
		status, _, _ := dashboardRequest(t, s.admin, "kman.localhost:"+port, "GET", "/ui/login", "")
		if status != 404 {
			t.Errorf("disabled dashboard sign-in: %d", status)
		}
	}
}

func TestDashboardAuditUsesForwardedBrowserAddressOnlyFromATrustedPeer(t *testing.T) {
	for _, tc := range []struct{ config, want string }{
		{"", "127.0.0.1"},
		// The proxy listener's trusted_proxies is not the dashboard's (L-7).
		{"trusted_proxies:\n  - 127.0.0.1\n", "127.0.0.1"},
		{"dashboard:\n  trusted_proxies:\n    - 127.0.0.1\n", "198.51.100.2"},
	} {
		h := installed(t)
		h.appendConfig(t, tc.config)
		s := h.serve(t)
		h.login(t, s)
		link := dashboardLink(t, h)
		status, _, _ := dashboardRequest(t, s.admin, link.Host, "POST", link.RequestURI(), "",
			http.Header{"X-Forwarded-For": {"192.0.2.3, 198.51.100.2"}})
		if status != http.StatusSeeOther {
			t.Fatalf("sign-in: %d", status)
		}
		out, _ := h.mustRun(t, "audit", "--json")
		var page struct {
			Entries []struct {
				Actor    string
				Action   string
				ClientIP string `json:"client_ip"`
			}
		}
		if err := json.Unmarshal([]byte(out), &page); err != nil {
			t.Fatal(err)
		}
		found := false
		for _, entry := range page.Entries {
			if entry.Action == "dashboard.sign_in" {
				found = true
				if entry.Actor != "owner" || entry.ClientIP != tc.want {
					t.Errorf("dashboard audit caller %+v, want owner from %s", entry, tc.want)
				}
			}
		}
		if !found {
			t.Error("no dashboard sign-in audit entry")
		}
	}
}
