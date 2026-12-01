package dashboard_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/adminapi"
	"github.com/kiranscript/kman/internal/dashboard"
	"github.com/kiranscript/kman/internal/store"
)

const testOrigin = "http://kman.localhost:8081"

type install struct {
	now   atomic.Int64
	svc   *admin.Service
	db    *store.Store
	owner string
	h     http.Handler
	log   bytes.Buffer
}

func newInstall(t *testing.T, origin string) *install {
	t.Helper()
	in := &install{}
	in.now.Store(time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC).Unix())
	db, err := store.Open(t.Context(), store.Options{Dir: t.TempDir(), Now: in.clock()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	in.db = db
	in.serve(t, origin)
	ctx := admin.WithCaller(t.Context(), admin.Caller{Actor: "system:test"})
	owner, err := in.svc.CreateAdminToken(ctx, admin.CreateAdminTokenRequest{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	in.owner = owner.Secret
	return in
}

func (in *install) clock() time.Time        { return time.Unix(in.now.Load(), 0) }
func (in *install) advance(d time.Duration) { in.now.Add(int64(d / time.Second)) }

func (in *install) serve(t *testing.T, raw string) {
	t.Helper()
	in.svc = admin.New(admin.Options{Store: in.db, Now: in.clock, DashboardOrigin: func() (string, string) { return raw, "8081" },
		Prices: func() admin.PriceTable {
			return admin.PriceTable{GeneratedAt: in.clock(), StaleAfter: 60 * 24 * time.Hour}
		}})
	o, err := dashboard.ParseOrigin(raw, false)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.NewTextHandler(&in.log, nil))
	in.h = dashboard.New(o, in.svc, dashboard.Options{Log: log}).Wrap(adminapi.Handler(in.svc, log))
}

func (in *install) mint(t *testing.T, secret, next string) *url.URL {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"next": next})
	w := in.request("POST", testOrigin+"/admin/v1/dashboard/login-links", string(body), map[string]string{"Authorization": "Bearer " + secret})
	if w.Code != 201 {
		t.Fatalf("mint: %d %s", w.Code, w.Body)
	}
	var result struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(result.URL)
	if err != nil {
		t.Fatal("invalid login URL")
	}
	return u
}

func (in *install) request(method, target, form string, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(form))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	for name, v := range headers {
		r.Header.Set(name, v)
	}
	w := httptest.NewRecorder()
	in.h.ServeHTTP(w, r)
	return w
}

func signedCookie(t *testing.T, w *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	cs := w.Result().Cookies()
	if w.Code != 303 || len(cs) != 1 {
		t.Fatalf("sign-in: %d, %d cookies, %s", w.Code, len(cs), w.Body)
	}
	return cs[0]
}

func TestLoginLinkSignsInOnce(t *testing.T) {
	in := newInstall(t, testOrigin)
	u := in.mint(t, in.owner, "").String()
	status := make(chan int, 2)
	for range 2 {
		go func() { status <- in.request("POST", u, "", nil).Code }()
	}
	a, b := <-status, <-status
	if !((a == 303 && b == 401) || (a == 401 && b == 303)) {
		t.Fatalf("two attempts: %d, %d", a, b)
	}
}

func TestLoginLinkExpiresAfter60Seconds(t *testing.T) {
	in := newInstall(t, testOrigin)
	u := in.mint(t, in.owner, "").String()
	in.advance(60 * time.Second)
	w := in.request("POST", u, "", nil)
	if w.Code != 401 || !strings.Contains(w.Body.String(), "kman dashboard") {
		t.Fatalf("expired: %d %s", w.Code, w.Body)
	}
}

func TestGetOfALoginLinkDoesNotUseIt(t *testing.T) {
	in := newInstall(t, testOrigin)
	u := in.mint(t, in.owner, "").String()
	for range 2 {
		w := in.request("GET", u, "", nil)
		if w.Code != 200 || !strings.Contains(w.Body.String(), "Sign in") || strings.Contains(w.Body.String(), "<script") || len(w.Result().Cookies()) != 0 {
			t.Fatalf("GET link: %d %s", w.Code, w.Body)
		}
	}
	signedCookie(t, in.request("POST", u, "", nil))
}

func (in *install) signIn(t *testing.T, secret string) *http.Cookie {
	t.Helper()
	u := in.mint(t, secret, "")
	return signedCookie(t, in.request("POST", u.String(), "", nil))
}

func (in *install) frame(cookie *http.Cookie) *httptest.ResponseRecorder {
	return in.request("GET", testOrigin+"/ui/", "", map[string]string{"Cookie": cookie.String()})
}

func TestSessionEndsWhenIdleOrOld(t *testing.T) {
	in := newInstall(t, testOrigin)
	idle := in.signIn(t, in.owner)
	in.advance(12 * time.Hour)
	if w := in.frame(idle); w.Code != 401 {
		t.Errorf("idle: %d", w.Code)
	}
	active := in.signIn(t, in.owner)
	for range 7 * 24 / 11 {
		in.advance(11 * time.Hour)
		if w := in.frame(active); w.Code != 200 {
			t.Fatalf("still active: %d", w.Code)
		}
	}
	in.advance(3 * time.Hour)
	if w := in.frame(active); w.Code != 401 {
		t.Errorf("absolute timeout: %d", w.Code)
	}
}

func TestSignOutEndsTheSession(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	w := in.request("POST", testOrigin+"/ui/logout", "", map[string]string{"Cookie": c.String()})
	expired := w.Result().Cookies()
	if w.Code != 303 || len(expired) != 1 || expired[0].MaxAge >= 0 || in.frame(c).Code != 401 {
		t.Fatalf("logout: %d, expiration %v, replay %d", w.Code, expired, in.frame(c).Code)
	}
}

func TestRotatingAnAdminTokenEndsItsSessionsAndLinks(t *testing.T) {
	in := newInstall(t, testOrigin)
	ctx := admin.WithCaller(t.Context(), admin.Caller{Actor: "owner"})
	other, err := in.svc.CreateAdminToken(ctx, admin.CreateAdminTokenRequest{Name: "other"})
	if err != nil {
		t.Fatal(err)
	}
	keep := in.signIn(t, in.owner)
	secret := other.Secret
	for _, revoke := range []bool{false, true} {
		c := in.signIn(t, secret)
		u := in.mint(t, secret, "")
		if revoke {
			_, err = in.svc.RevokeAdminToken(ctx, admin.AdminTokenName{Name: "other"})
		} else {
			var next admin.CreatedAdminToken
			next, err = in.svc.RotateAdminToken(ctx, admin.AdminTokenName{Name: "other"})
			secret = next.Secret
		}
		if err != nil {
			t.Fatal(err)
		}
		if in.frame(c).Code != 401 || in.request("POST", u.String(), "", nil).Code != 401 || in.frame(keep).Code != 200 {
			t.Fatal("token change invalidated the wrong session or link")
		}
	}
}

func TestRestartEndsEverySession(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	u := in.mint(t, in.owner, "")
	in.serve(t, testOrigin)
	if in.frame(c).Code != 401 || in.request("POST", u.String(), "", nil).Code != 401 {
		t.Fatal("restart kept a browser credential")
	}
}

func TestWrongTokensDoNotLockOutTheRightOne(t *testing.T) {
	in := newInstall(t, testOrigin)
	for range 40 {
		if w := in.request("POST", testOrigin+"/ui/login", "token=wrong", nil); w.Code != 401 {
			t.Fatalf("wrong token: %d", w.Code)
		}
	}
	signedCookie(t, in.request("POST", testOrigin+"/ui/login", url.Values{"token": {in.owner}}.Encode(), nil))
	if got := strings.Count(in.log.String(), "dashboard sign-in refused"); got != 1 {
		t.Errorf("rapid failures wrote %d log entries, want 1", got)
	}
}

func TestDashboardLogsNoLoginLinkOrToken(t *testing.T) {
	in := newInstall(t, testOrigin)
	u := in.mint(t, in.owner, "")
	c := signedCookie(t, in.request("POST", u.String(), "", nil))
	in.request("POST", testOrigin+"/ui/login", url.Values{"token": {in.owner}}.Encode(), map[string]string{"Cookie": c.String()})
	// A page's key, and the proof made with it, stay out of the log too.
	in.frame(c)
	fresh := in.signIn(t, in.owner)
	id, key := pageKey(t, in.frame(fresh).Body.String())
	answer := in.browse(nil, "/ui/alive?page="+id+"&nonce="+nonce).Body.String()
	in.browse(fresh, "/ui/session")
	in.stream(t, fresh, id)
	log := in.log.String()
	for _, secret := range []string{strings.TrimPrefix(u.Path, "/ui/login/"), in.owner, c.Value, fresh.Value,
		base64.RawURLEncoding.EncodeToString(key), id, nonce, answer} {
		if strings.Contains(log, secret) {
			t.Error("dashboard log contains a credential")
		}
	}
	if !strings.Contains(log, "route=/ui/login/") {
		t.Error("dashboard login route missing in the server log")
	}
}

func TestADashboardCookieIsNeverAccepted(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	for _, tc := range []struct{ method, path string }{{"GET", "/whoami"}, {"POST", "/dashboard/login-links"}} {
		w := in.request(tc.method, testOrigin+"/admin/v1"+tc.path, "", map[string]string{"Cookie": c.String()})
		if w.Code != 401 {
			t.Errorf("%s with cookie: %d", tc.path, w.Code)
		}
	}
}

func TestDashboardAuditNamesTheActorAndAddress(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	in.request("POST", testOrigin+"/ui/logout", "", map[string]string{"Cookie": c.String()})
	ctx := admin.WithCaller(context.Background(), admin.Caller{Actor: "owner"})
	page, err := in.svc.Audit(ctx, admin.AuditQuery{})
	if err != nil {
		t.Fatal(err)
	}
	for i, action := range []string{"dashboard.login_link", "dashboard.sign_in", "dashboard.sign_out"} {
		if len(page.Entries) != 4 || page.Entries[i+1].Action != action || page.Entries[i+1].Actor != "owner" || page.Entries[i+1].ClientIP != "192.0.2.1" {
			t.Fatalf("audit: %+v", page.Entries)
		}
	}
}

func TestSessionCookieAttributes(t *testing.T) {
	for _, tc := range []struct {
		origin, name string
		secure       bool
	}{
		{testOrigin, "kman_session_8081", false},
		{"https://dashboard.example", "__Host-kman_session_443", true},
	} {
		in := newInstall(t, tc.origin)
		link := in.mint(t, in.owner, "")
		c := signedCookie(t, in.request("POST", link.String(), "", nil))
		if c.Name != tc.name || c.Secure != tc.secure || c.Path != "/" || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode ||
			c.Domain != "" || c.MaxAge != 0 || !c.Expires.IsZero() || len(c.Value) != 43 {
			t.Errorf("%s: session cookie attributes differ from ADR 0016", tc.origin)
		}
	}
}

func TestACookieAddedBesideTheSessionDoesNothing(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	fake := c.Name + "=" + strings.Repeat("A", 43)
	valid := c.Name + "=" + c.Value
	for _, tc := range []struct {
		header string
		status int
	}{
		{fake, 401}, {fake + "; " + valid, 200}, {valid + "; " + fake, 200},
		{strings.Repeat(fake+"; ", 7) + valid, 200},
		{strings.Repeat(fake+"; ", 8) + valid, 401},
	} {
		w := in.request("GET", testOrigin+"/ui/", "", map[string]string{"Cookie": tc.header})
		if w.Code != tc.status {
			t.Errorf("duplicate cookie check: got %d, want %d", w.Code, tc.status)
		}
	}
}

func TestDashboardServesOnlyItsOwnOrigin(t *testing.T) {
	const origin = "https://dashboard.example"
	in := newInstall(t, origin)
	link := in.mint(t, in.owner, "")
	if link.Scheme != "https" || link.Host != "dashboard.example" {
		t.Fatal("login link has the wrong origin")
	}
	for _, host := range []string{"localhost:8081", "127.0.0.1:8081", "[::1]:8081", "kman.localhost:8081"} {
		u := *link
		u.Host = host
		w := in.request("GET", u.String(), "", nil)
		if w.Code != 200 || !strings.Contains(w.Body.String(), origin+"/ui/") || len(w.Result().Cookies()) != 0 ||
			strings.Contains(w.Body.String(), link.Path) {
			t.Errorf("%s did not get the fixed origin page", host)
		}
		if w := in.request("POST", u.String(), "", nil); w.Code != 405 {
			t.Errorf("%s: POST = %d", host, w.Code)
		}
	}
	signedCookie(t, in.request("POST", link.String(), "", nil))
}

func TestDashboardRefusesCrossOriginRequests(t *testing.T) {
	in := newInstall(t, testOrigin)
	c := in.signIn(t, in.owner)
	for _, tc := range []struct {
		method, path string
		headers      map[string]string
	}{
		{"POST", "/ui/logout", map[string]string{"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"}},
		{"POST", "/ui/logout", map[string]string{"Sec-Fetch-Site": "same-site", "Origin": "http://kman.localhost:8082"}},
		{"POST", "/ui/logout", map[string]string{"Origin": "http://kman.localhost:8082"}},
		{"GET", "/ui/", map[string]string{"Sec-Fetch-Site": "same-site", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate"}},
		{"GET", "/ui/", map[string]string{"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors"}},
	} {
		tc.headers["Cookie"] = c.Name + "=" + c.Value
		w := in.request(tc.method, testOrigin+tc.path, "", tc.headers)
		if w.Code != 403 {
			t.Errorf("%s %s: got %d for %v", tc.method, tc.path, w.Code, tc.headers["Sec-Fetch-Site"])
		}
	}
	if in.frame(c).Code != 200 {
		t.Error("cross-origin attempt ended the session")
	}
}

func TestSignInReturnsOnlyToADashboardPath(t *testing.T) {
	in := newInstall(t, testOrigin)
	for _, tc := range []struct{ next, want string }{
		{"/ui/keys/key_1", "/ui/keys/key_1"},
		{"/ui/" + strings.Repeat("a", 200), "/ui/" + strings.Repeat("a", 200)},
		{"/ui/" + strings.Repeat("a", 201), "/ui/"},
		{"/ui/a//b", "/ui/"}, {"/ui/a/../b", "/ui/"}, {"/ui/./b", "/ui/"},
		{"/ui/a%2fb", "/ui/"}, {"/ui/a;whoami", "/ui/"}, {"/ui/a?b", "/ui/"},
		{"//example.com", "/ui/"}, {"/admin/v1/settings", "/ui/"},
	} {
		u := in.mint(t, in.owner, tc.next)
		if next := u.Query().Get("next"); (tc.want == "/ui/" && next != "") || (tc.want != "/ui/" && next != tc.want) {
			t.Errorf("minted link next = %q, want %q", next, tc.want)
		}
		form := url.Values{"next": {tc.next}, "token": {in.owner}}.Encode()
		for _, target := range []string{testOrigin + "/ui/login", u.String()} {
			w := in.request("POST", target, form, nil)
			if w.Code != 303 || w.Header().Get("Location") != tc.want {
				t.Errorf("next %q, status %d, location %q", tc.next, w.Code, w.Header().Get("Location"))
			}
		}
	}
	// A signed-in page prints the same command, by the same check.
	c := in.signIn(t, in.owner)
	for path, want := range map[string]string{"/ui/keys/key_1": "kman dashboard --next /ui/keys/key_1", "/ui/keys/a;whoami": "kman dashboard"} {
		if body := in.browse(c, path).Body.String(); !strings.Contains(body, `data-command="`+want+`"`) {
			t.Errorf("%s: the page does not name %q", path, want)
		}
	}
	ws := in.request("GET", testOrigin+"/ui/login?next=%2Fui%2Ffoo%3Bwhoami", "", nil)
	if strings.Contains(ws.Body.String(), "whoami") || strings.Contains(ws.Body.String(), "<details open") ||
		strings.Index(ws.Body.String(), "kman dashboard") >= strings.Index(ws.Body.String(), "No terminal?") {
		t.Error("sign-in page must lead with a safe command and have a closed fallback")
	}
}

func TestSignInClearsTheBrowsersCacheAndStorage(t *testing.T) {
	in := newInstall(t, testOrigin)
	u := in.mint(t, in.owner, "").String()
	for i, w := range []*httptest.ResponseRecorder{
		in.request("GET", testOrigin+"/ui/login", "", nil),
		in.request("POST", testOrigin+"/ui/login", "token=wrong", nil),
		in.request("GET", u, "", nil),
		in.request("POST", u, "", nil),
		in.request("POST", u, "", nil),
		in.request("GET", testOrigin+"/ui/missing", "", map[string]string{"Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin"}),
	} {
		if w.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
			t.Errorf("sign-in response %d did not clear cache and storage", i)
		}
	}
}

func TestAServiceWorkerCheckGetsOneThatUnregisters(t *testing.T) {
	in := newInstall(t, testOrigin)
	for _, path := range []string{"/ui/", "/ui/login", "/admin/v1/whoami", "/metrics", "/old.js"} {
		w := in.request("GET", testOrigin+path, "", map[string]string{"Service-Worker": "script"})
		if w.Code != 200 || !strings.Contains(w.Body.String(), "self.registration.unregister()") ||
			!strings.Contains(w.Header().Get("Content-Type"), "javascript") {
			t.Errorf("%s: no unregistering script", path)
		}
	}
}

func TestDashboardCredentialLimitsAndBrowserSessionReplacement(t *testing.T) {
	in := newInstall(t, testOrigin)
	old := in.mint(t, in.owner, "").String()
	for range 16 {
		in.mint(t, in.owner, "")
	}
	if w := in.request("POST", old, "", nil); w.Code != 401 {
		t.Error("kept more than 16 links")
	}
	oldSession := in.signIn(t, in.owner)
	for range 32 {
		in.signIn(t, in.owner)
	}
	if in.frame(oldSession).Code != 401 {
		t.Error("kept more than 32 sessions")
	}
	active := in.signIn(t, in.owner)
	fresh := signedCookie(t, in.request("POST", in.mint(t, in.owner, "").String(), "", map[string]string{"Cookie": active.Name + "=" + active.Value}))
	if active.Value == fresh.Value || in.frame(active).Code != 401 || in.frame(fresh).Code != 200 {
		t.Error("sign-in did not replace the browser session")
	}
}

func TestStaticFilesHaveANewPathEachStart(t *testing.T) {
	in := newInstall(t, testOrigin)
	page := in.request("GET", testOrigin+"/ui/login", "", nil).Body.String()
	split := strings.SplitN(page, `href="/ui/static/`, 2)
	if len(split) != 2 {
		t.Fatal("no static path")
	}
	path := "/ui/static/" + strings.SplitN(split[1], `"`, 2)[0]
	if w := in.request("GET", testOrigin+path, "", nil); w.Code != 200 {
		t.Fatalf("asset: %d", w.Code)
	}
	in.serve(t, testOrigin)
	if w := in.request("GET", testOrigin+path, "", nil); w.Code != 404 {
		t.Errorf("old asset path: %d", w.Code)
	}
}

func TestDashboardRefusesHTTPSignInAtAnHTTPSOrigin(t *testing.T) {
	in := newInstall(t, "https://dashboard.example")
	u := in.mint(t, in.owner, "")
	u.Scheme = "http" // the HTTP connection accepted by a TLS reverse proxy's backend
	for _, origin := range []string{"", "http://dashboard.example"} {
		w := in.request("POST", u.String(), "", map[string]string{"Origin": origin, "Sec-Fetch-Site": "same-origin"})
		if w.Code != 403 || len(w.Result().Cookies()) != 0 {
			t.Errorf("HTTP sign-in with Origin %q: status %d", origin, w.Code)
		}
	}
	w := in.request("POST", u.String(), "", map[string]string{"Origin": "https://dashboard.example", "Sec-Fetch-Site": "same-origin"})
	signedCookie(t, w)
}

func TestSignInIgnoresMalformedReturnQueryOnPost(t *testing.T) {
	in := newInstall(t, testOrigin)
	u := in.mint(t, in.owner, "")
	u.RawQuery = "next=%ZZ"
	w := in.request("POST", u.String(), "", nil)
	signedCookie(t, w)
	if w.Header().Get("Location") != "/ui/" {
		t.Errorf("malformed next redirected to %q", w.Header().Get("Location"))
	}
}

func TestHTTPSDashboardPasteFormAlwaysTargetsHTTPS(t *testing.T) {
	const origin = "https://dashboard.example"
	in := newInstall(t, origin)
	for _, path := range []string{"/ui/login", "/ui/"} {
		w := in.request("GET", "http://dashboard.example"+path, "", map[string]string{"Accept": "text/html"})
		if !strings.Contains(w.Body.String(), `action="https://dashboard.example/ui/login"`) {
			t.Errorf("%s did not bind its credential form to HTTPS", path)
		}
	}
}
