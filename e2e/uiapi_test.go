package e2e_test

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

var uiSetupURLRe = regexp.MustCompile(`msg="dashboard setup required" url=(https?://[^\s"]+/ui/setup/(\S+))`)

func waitSetupURL(t *testing.T, s *server) (*url.URL, string) {
	t.Helper()
	for range 200 {
		if m := uiSetupURLRe.FindStringSubmatch(s.logs.String()); m != nil {
			u, err := url.Parse(m[1])
			if err != nil {
				t.Fatalf("parse setup URL %q: %v", m[1], err)
			}
			return u, m[2]
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("kman serve did not log dashboard setup URL:\n%s", s.logs)
	return nil, ""
}

func uiClientFor(dialAddr string) *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{
		Timeout: 30 * time.Second,
		Jar:     jar,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, dialAddr)
			},
		},
	}
}

func uiCompleteSetup(t *testing.T, client *http.Client, origin, setupToken, password string) *http.Cookie {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, origin+"/ui/api/auth/setup/"+setupToken,
		strings.NewReader(`{"password":"`+password+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", origin)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST setup = %d: %s", resp.StatusCode, body)
	}
	for _, c := range resp.Cookies() {
		if strings.HasPrefix(c.Name, "kman_session_") || strings.HasPrefix(c.Name, "__Host-kman_session_") {
			return c
		}
	}
	t.Fatal("setup response set no dashboard session cookie")
	return nil
}

func uiRawRequest(t *testing.T, addr, host, method, path, body, cookie string, headers ...http.Header) (int, string, string) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	client := &http.Client{
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	r, err := http.NewRequestWithContext(t.Context(), method, "http://"+addr+path, rd)
	if err != nil {
		t.Fatal(err)
	}
	r.Host = host
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if cookie != "" {
		r.Header.Set("Cookie", cookie)
	}
	for _, hdr := range headers {
		for k, values := range hdr {
			r.Header[k] = values
		}
	}
	resp, err := client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode, resp.Header.Get("Set-Cookie"), resp.Header.Get("Kman-Session")
}

func TestMetricsRefusesTheDashboardCookie(t *testing.T) {
	t.Parallel()
	h := installed(t)
	s := h.serve(t)
	setupURL, tok := waitSetupURL(t, s)
	origin := setupURL.Scheme + "://" + setupURL.Host
	client := uiClientFor(s.admin)
	cookie := uiCompleteSetup(t, client, origin, tok, "metrics-cookie-test-pw")

	status, _, _ := uiRawRequest(t, s.admin, setupURL.Host, http.MethodGet, "/metrics", "", cookie.Name+"="+cookie.Value)
	if status != http.StatusUnauthorized {
		t.Errorf("/metrics accepted a dashboard cookie: status %d, want 401", status)
	}
}

func TestDashboardUsesASeparateListenerWithUnixAdmin(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses a Unix socket")
	}
	h := installed(t)
	socket := "unix:" + shortUnixSocketPath(t)
	h.editConfig(t, "admin_listen: 127.0.0.1:0", "admin_listen: "+socket)
	h.appendConfig(t, "dashboard_listen: 127.0.0.1:0\n")
	s := h.serve(t)

	setupURL, tok := waitSetupURL(t, s)
	_, port, _ := net.SplitHostPort(setupURL.Host)
	dashboardAddr := net.JoinHostPort("127.0.0.1", port)
	origin := setupURL.Scheme + "://" + setupURL.Host
	client := uiClientFor(dashboardAddr)
	cookie := uiCompleteSetup(t, client, origin, tok, "separate-listener-pw")
	if cookie.Value == "" {
		t.Fatal("expected non-empty session cookie on separate dashboard listener")
	}
	status, _, _ := uiRawRequest(t, dashboardAddr, setupURL.Host, http.MethodGet, "/admin/v1/openapi.json", "", "")
	if status != http.StatusNotFound {
		t.Errorf("dashboard listener serves the admin API: %d", status)
	}
	if status := get(t, socket, "/ui/api/auth/status"); status != http.StatusNotFound {
		t.Errorf("Unix socket serves the dashboard UI API: %d", status)
	}
	if status := get(t, socket, "/ui/login"); status != http.StatusNotFound {
		t.Errorf("Unix socket serves the dashboard: %d", status)
	}
}

func TestDashboardDisabledKeepsTheAdminAPIAvailable(t *testing.T) {
	t.Parallel()
	for _, setting := range []string{"dashboard: false\n", "dashboard:\n  url: http://not-loopback.example\n"} {
		h := installed(t)
		h.appendConfig(t, setting)
		s := h.serve(t)
		if code := get(t, s.admin, "/admin/v1/openapi.json"); code != http.StatusOK {
			t.Errorf("admin API with disabled dashboard = %d, want 200", code)
		}
		_, port, _ := net.SplitHostPort(s.admin)
		for _, p := range []string{"/ui/login", "/ui/api/auth/status"} {
			status, _, _ := uiRawRequest(t, s.admin, "kman.localhost:"+port, http.MethodGet, p, "", "")
			if status != http.StatusNotFound {
				t.Errorf("disabled dashboard %s = %d, want 404", p, status)
			}
		}
	}
}

func TestDashboardAuditUsesForwardedBrowserAddressOnlyFromATrustedPeer(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ config, want string }{
		{"", "127.0.0.1"},
		// The proxy listener's trusted_proxies is not the dashboard's (L-7).
		{"trusted_proxies:\n  - 127.0.0.1\n", "127.0.0.1"},
		{"dashboard:\n  trusted_proxies:\n    - 127.0.0.1\n", "198.51.100.2"},
	} {
		h := installed(t)
		h.appendConfig(t, tc.config)
		s := h.serve(t)
		setupURL, tok := waitSetupURL(t, s)
		origin := setupURL.Scheme + "://" + setupURL.Host
		client := uiClientFor(s.admin)
		const pw = "trusted-proxy-audit-pw"
		uiCompleteSetup(t, client, origin, tok, pw)

		status, _, _ := uiRawRequest(t, s.admin, setupURL.Host, http.MethodPost, "/ui/api/auth/login",
			`{"password":"`+pw+`"}`, "", http.Header{
				"Origin":         {origin},
				"Sec-Fetch-Site": {"same-origin"},
				"X-Forwarded-For": {"192.0.2.3, 198.51.100.2"},
			})
		if status != http.StatusOK {
			t.Fatalf("password login = %d, want 200", status)
		}
		h.mintAdminTokenFromSession(t, client, origin, pw)
		api := h.adminClient(t, s)
		page := api.mustListAudit(t, admin.AuditQuery{Action: "dashboard.password_login", Limit: 10})
		found := false
		for _, entry := range page.Entries {
			if entry.Action == "dashboard.password_login" {
				found = true
				if entry.Actor != "operator" || entry.ClientIP != tc.want {
					t.Errorf("dashboard audit caller %+v, want operator from %s", entry, tc.want)
				}
			}
		}
		if !found {
			t.Error("no dashboard.password_login audit entry")
		}
	}
}

func TestAnOpenDashboardStreamDoesNotHoldKmanFromStopping(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Windows cannot send SIGTERM to another process")
	}
	h := installed(t)
	s := h.serve(t)
	setupURL, tok := waitSetupURL(t, s)
	origin := setupURL.Scheme + "://" + setupURL.Host
	client := uiClientFor(s.admin)
	cookie := uiCompleteSetup(t, client, origin, tok, "stream-shutdown-pw")

	r, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+s.admin+"/ui/api/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Host = setupURL.Host
	r.Header.Set("Cookie", cookie.Name+"="+cookie.Value)
	streamClient := &http.Client{Transport: &http.Transport{Proxy: nil}}
	resp, err := streamClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/stream = %d, want 200", resp.StatusCode)
	}

	lines := bufio.NewScanner(resp.Body)
	if !lines.Scan() || !strings.Contains(lines.Text(), ": kman stream") {
		t.Fatalf("unexpected stream opening frame %q (%v)", lines.Text(), lines.Err())
	}

	asked := time.Now()
	if err := s.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if code := s.wait(t); code != 0 {
		t.Fatalf("kman serve exited %d:\n%s", code, s.logs)
	}
	if took := time.Since(asked); took > 5*time.Second {
		t.Errorf("kman took %v to stop with a stream open", took)
	}
	for lines.Scan() {
	}
	if strings.Contains(s.logs.String(), "level=ERROR") {
		t.Errorf("stopping logged an error:\n%s", s.logs)
	}
}
