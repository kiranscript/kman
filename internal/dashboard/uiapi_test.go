package dashboard_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/adminapi"
	"github.com/kiranscript/kman/internal/dashboard"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

const testOrigin = "http://kman.localhost:8081"

type uiInstall struct {
	now   atomic.Int64
	db    *store.Store
	vault *vault.Vault
	bus   *events.Bus
	svc   *admin.Service
	ui    *dashboard.Server
	h     http.Handler
	owner string
}

type uiMasterKey struct{}

func (uiMasterKey) MasterKey() ([]byte, error) { return make([]byte, vault.KeySize), nil }
func (uiMasterKey) String() string             { return "test-master-key" }

func newUIInstall(t *testing.T, rawOrigin string, withBus bool) *uiInstall {
	t.Helper()
	in := &uiInstall{}
	in.now.Store(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).UnixMilli())

	db, err := store.Open(t.Context(), store.Options{Dir: t.TempDir(), Now: in.clock()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	in.db = db

	v, wk, err := vault.Create(uiMasterKey{}, "dek_ui_test", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	in.vault = v
	if err := db.Do(t.Context(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{
			ID: wk.ID, Wrapped: wk.Wrapped, Nonce: wk.Nonce, KEKFingerprint: wk.Fingerprint, CreatedAt: in.clock(),
		})
	}); err != nil {
		t.Fatal(err)
	}

	if withBus {
		in.bus = events.New(events.Options{})
		busCtx, cancelBus := context.WithCancel(t.Context())
		busDone := make(chan struct{})
		go func() {
			in.bus.Run(busCtx)
			close(busDone)
		}()
		t.Cleanup(func() {
			cancelBus()
			<-busDone
		})
	}

	in.serve(t, rawOrigin)

	tok, err := in.svc.CreateAdminToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}),
		admin.CreateAdminTokenRequest{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	in.owner = tok.Secret
	return in
}

func (in *uiInstall) clock() time.Time        { return time.UnixMilli(in.now.Load()).UTC() }
func (in *uiInstall) advance(d time.Duration) { in.now.Add(d.Milliseconds()) }

func (in *uiInstall) serve(t *testing.T, rawOrigin string) {
	t.Helper()
	in.svc = admin.New(admin.Options{
		Store:           in.db,
		Now:             in.clock,
		Vault:           in.vault,
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
		Events:          in.bus,
		StreamBuffer:    2,
		Argon2:          admin.Argon2Params{Time: 1, Memory: 64, Threads: 1},
		DashboardOrigin: func() (string, string) { return rawOrigin, "8081" },
		Prices: func() admin.PriceTable {
			return admin.PriceTable{GeneratedAt: in.clock(), StaleAfter: 60 * 24 * time.Hour}
		},
	})
	origin, err := dashboard.ParseOrigin(rawOrigin, false)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	in.ui = dashboard.New(origin, in.svc, dashboard.Options{Log: log, Now: in.clock})
	v1 := adminapi.HandlerWith("/ui/api/v1", in.svc, log, func(w http.ResponseWriter, r *http.Request, info adminapi.RouteInfo) (context.Context, bool) {
		return in.ui.AuthorizeUIAPIRoute(w, r, info.ID)
	})
	in.ui.MountUIAPI("/ui/api/v1", v1)
	in.h = in.ui.Wrap(adminapi.Handler(in.svc, log))
}

func (in *uiInstall) req(method, target, body string, headers map[string]string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	r := httptest.NewRequest(method, target, rd)
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	in.h.ServeHTTP(w, r)
	return w
}

func decodeAPIError(t *testing.T, body []byte) (code, msg string) {
	t.Helper()
	var env struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("invalid error JSON %q: %v", string(body), err)
	}
	return env.Error.Code, env.Error.Message
}

func TestUIAPISetupAuthHostCSRFAndStepUp(t *testing.T) {
	in := newUIInstall(t, testOrigin, false)

	// 1. Host allowlist enforced on /ui/api/* (127.0.0.1 and foreign hosts refused with 421).
	for _, badOrigin := range []string{"http://127.0.0.1:8081", "http://localhost:8081", "http://evil.example:8081"} {
		w := in.req("GET", badOrigin+"/ui/api/auth/status", "", nil)
		if w.Code != http.StatusMisdirectedRequest {
			t.Errorf("GET status on %s = %d, want 421", badOrigin, w.Code)
		}
		if got := w.Header().Get("Content-Security-Policy"); got == "" {
			t.Errorf("missing security headers on 421 from %s", badOrigin)
		}
	}

	// 2. Public auth status before setup.
	w := in.req("GET", testOrigin+"/ui/api/auth/status", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /ui/api/auth/status = %d %s", w.Code, w.Body.String())
	}
	var st struct {
		NeedsSetup    bool                  `json:"needs_setup"`
		Authenticated bool                  `json:"authenticated"`
		Session       *admin.BrowserSession `json:"session"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if !st.NeedsSetup || st.Authenticated || st.Session != nil {
		t.Fatalf("initial status = %+v, want needs_setup=true authenticated=false", st)
	}

	// 3. Unauthenticated request to /ui/api/v1/* returns 401 + Kman-Session: ended JSON.
	wUnauth := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil)
	if wUnauth.Code != http.StatusUnauthorized || wUnauth.Header().Get("Kman-Session") != "ended" {
		t.Fatalf("unauth /ui/api/v1/keys = %d, Kman-Session=%q, want 401 ended", wUnauth.Code, wUnauth.Header().Get("Kman-Session"))
	}
	if code, _ := decodeAPIError(t, wUnauth.Body.Bytes()); code != "unauthorized" {
		t.Errorf("unauth code = %q, want unauthorized", code)
	}

	// Bearer admin token is NEVER accepted on /ui/api/v1/*.
	wBearer := in.req("GET", testOrigin+"/ui/api/v1/keys", "", map[string]string{"Authorization": "Bearer " + in.owner})
	if wBearer.Code != http.StatusUnauthorized || wBearer.Header().Get("Kman-Session") != "ended" {
		t.Fatalf("bearer on /ui/api/v1/keys = %d, Kman-Session=%q, want 401 ended", wBearer.Code, wBearer.Header().Get("Kman-Session"))
	}

	// 4. Setup token check does not consume token; invalid token returns 401 without Kman-Session: ended.
	tok, err := in.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	wBadTok := in.req("GET", testOrigin+"/ui/api/auth/setup/not-a-valid-token", "", nil)
	if wBadTok.Code != http.StatusUnauthorized || wBadTok.Header().Get("Kman-Session") != "" {
		t.Errorf("bad setup token = %d, Kman-Session=%q", wBadTok.Code, wBadTok.Header().Get("Kman-Session"))
	}
	for range 2 {
		wChk := in.req("GET", testOrigin+"/ui/api/auth/setup/"+tok.Token, "", nil)
		if wChk.Code != http.StatusOK {
			t.Fatalf("GET setup token = %d %s", wChk.Code, wChk.Body.String())
		}
		var checked admin.SetupToken
		if err := json.Unmarshal(wChk.Body.Bytes(), &checked); err != nil {
			t.Fatal(err)
		}
		if checked.ID != tok.ID || checked.Token != "" || checked.Purpose != admin.SetupPurposeSetup {
			t.Fatalf("checked = %+v", checked)
		}
	}

	// 5. Cross-origin POST setup is rejected with 403 and NO Clear-Site-Data, leaving token unconsumed.
	for _, hdrs := range []map[string]string{
		{"Sec-Fetch-Site": "cross-site"},
		{"Sec-Fetch-Site": "same-site"},
		{"Origin": "http://kman.localhost:8082"},
		{"Sec-Fetch-Site": "unexpected"},
	} {
		wCSRF := in.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"correct-horse-battery"}`, hdrs)
		if wCSRF.Code != http.StatusForbidden {
			t.Errorf("CSRF POST setup %v = %d, want 403", hdrs, wCSRF.Code)
		}
		if wCSRF.Header().Get("Clear-Site-Data") != "" || len(wCSRF.Result().Cookies()) != 0 {
			t.Errorf("CSRF refusal leaked Clear-Site-Data or cookie: %v", wCSRF.Header())
		}
	}

	// 6. Valid POST /ui/api/auth/setup/{token} sets Clear-Site-Data and session cookie.
	wSetup := in.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"correct-horse-battery"}`, map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
		"User-Agent":     "Mozilla/5.0 Chrome/131.0",
	})
	if wSetup.Code != http.StatusOK {
		t.Fatalf("POST setup = %d %s", wSetup.Code, wSetup.Body.String())
	}
	if wSetup.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Errorf("Clear-Site-Data = %q", wSetup.Header().Get("Clear-Site-Data"))
	}
	cookies := wSetup.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != "kman_session_8081" || cookies[0].Path != "/" || cookies[0].Domain != "" ||
		cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode ||
		cookies[0].MaxAge != 0 || !cookies[0].Expires.IsZero() {
		t.Fatalf("setup cookies = %+v", cookies)
	}
	sessionCookie := cookies[0]

	// Token is now consumed; status reflects needs_setup=false and authenticated=true.
	if wReuse := in.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"correct-horse-battery"}`, nil); wReuse.Code != http.StatusUnauthorized {
		t.Errorf("reused setup token = %d, want 401", wReuse.Code)
	}
	wSt2 := in.req("GET", testOrigin+"/ui/api/auth/status", "", nil, sessionCookie)
	if err := json.Unmarshal(wSt2.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.NeedsSetup || !st.Authenticated || st.Session == nil || !st.Session.Current {
		t.Fatalf("authenticated status = %+v", st)
	}

	// 7. /admin/v1/* rejects the browser session cookie on every route.
	for _, tc := range []struct{ method, path string }{
		{"GET", "/admin/v1/keys"},
		{"GET", "/admin/v1/whoami"},
		{"GET", "/admin/v1/settings"},
		{"POST", "/admin/v1/dashboard/login-links"},
	} {
		wAdm := in.req(tc.method, testOrigin+tc.path, "", nil, sessionCookie)
		if wAdm.Code != http.StatusUnauthorized {
			t.Errorf("%s %s with browser cookie = %d, want 401", tc.method, tc.path, wAdm.Code)
		}
	}

	// 8. Authenticated non-step-up /ui/api/v1/* routes succeed.
	wUp := in.req("POST", testOrigin+"/ui/api/v1/upstreams", `{"name":"openai","preset":"openai"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, sessionCookie)
	if wUp.Code != http.StatusCreated {
		t.Fatalf("POST /ui/api/v1/upstreams = %d %s", wUp.Code, wUp.Body.String())
	}
	wCred := in.req("POST", testOrigin+"/ui/api/v1/credentials", `{"upstream":"openai","name":"main","secret":"sk-test-123"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, sessionCookie)
	if wCred.Code != http.StatusCreated {
		t.Fatalf("POST /ui/api/v1/credentials = %d %s", wCred.Code, wCred.Body.String())
	}
	wKeys := in.req("GET", testOrigin+"/ui/api/v1/keys", "", map[string]string{"Sec-Fetch-Site": "same-origin"}, sessionCookie)
	if wKeys.Code != http.StatusOK {
		t.Fatalf("GET /ui/api/v1/keys = %d %s", wKeys.Code, wKeys.Body.String())
	}

	// Cross-origin GET/PATCH/DELETE on /ui/api/v1/* are rejected with 403.
	for _, tc := range []struct {
		method, path string
		headers      map[string]string
	}{
		{"GET", "/ui/api/v1/keys", map[string]string{"Sec-Fetch-Site": "cross-site"}},
		{"GET", "/ui/api/v1/keys", map[string]string{"Sec-Fetch-Site": "same-site"}},
		{"PATCH", "/ui/api/v1/settings", map[string]string{"Sec-Fetch-Site": "cross-site"}},
		{"DELETE", "/ui/api/v1/upstreams/openai", map[string]string{"Origin": "http://kman.localhost:8082"}},
	} {
		wBad := in.req(tc.method, testOrigin+tc.path, "", tc.headers, sessionCookie)
		if wBad.Code != http.StatusForbidden {
			t.Errorf("%s %s (%v) = %d, want 403", tc.method, tc.path, tc.headers, wBad.Code)
		}
	}

	// 9. All 10 step-up routes return 403 step_up_required when not elevated.
	stepUpCalls := []struct {
		method, path, body string
	}{
		{"POST", "/ui/api/v1/admin-tokens", `{"name":"ci"}`},
		{"POST", "/ui/api/v1/admin-tokens/owner/rotate", ""},
		{"POST", "/ui/api/v1/admin-tokens/owner/revoke", ""},
		{"PATCH", "/ui/api/v1/upstreams/openai", `{"host":"api.openai.com"}`},
		{"POST", "/ui/api/v1/upstreams/openai/sync", `{"revision":1}`},
		{"DELETE", "/ui/api/v1/upstreams/openai", ""},
		{"PATCH", "/ui/api/v1/credentials/openai-main", `{"name":"renamed"}`},
		{"DELETE", "/ui/api/v1/credentials/openai-main", ""},
		{"POST", "/ui/api/v1/backup", ""},
		{"POST", "/ui/api/v1/prune", `{"before":"2026-11-01T00:00:00Z"}`},
	}
	for _, tc := range stepUpCalls {
		wSU := in.req(tc.method, testOrigin+tc.path, tc.body, map[string]string{"Sec-Fetch-Site": "same-origin"}, sessionCookie)
		if wSU.Code != http.StatusForbidden {
			t.Errorf("%s %s without step-up = %d %s, want 403", tc.method, tc.path, wSU.Code, wSU.Body.String())
			continue
		}
		if code, _ := decodeAPIError(t, wSU.Body.Bytes()); code != "step_up_required" {
			t.Errorf("%s %s without step-up code = %q, want step_up_required", tc.method, tc.path, code)
		}
	}

	// Ensure none of the step-up mutations took effect (backup didn't write audit, owner wasn't rotated).
	wWho := in.req("GET", testOrigin+"/admin/v1/whoami", "", map[string]string{"Authorization": "Bearer " + in.owner})
	if wWho.Code != http.StatusOK {
		t.Fatalf("owner token unexpectedly modified: %d", wWho.Code)
	}
	var unused bytes.Buffer
	_ = unused
}

func TestUIAPILoginSessionsStepUpPasswordAndHTTPSOrigin(t *testing.T) {
	in := newUIInstall(t, testOrigin, false)

	// Login before setup returns 409 conflict.
	wPre := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"correct-horse-battery"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if wPre.Code != http.StatusConflict {
		t.Fatalf("pre-setup login = %d %s, want 409", wPre.Code, wPre.Body.String())
	}

	// Setup initial password.
	tok, err := in.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	wSetup := in.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"initial-operator-pw"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if wSetup.Code != http.StatusOK {
		t.Fatalf("setup = %d %s", wSetup.Code, wSetup.Body.String())
	}
	s1Cookie := wSetup.Result().Cookies()[0]

	// Failed login rate-limiting returns 429 + Retry-After header.
	for i := range 3 {
		wBad := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"wrong-password-123"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
		if wBad.Code != http.StatusUnauthorized || wBad.Header().Get("Kman-Session") != "" {
			t.Fatalf("bad login %d = %d, Kman-Session=%q", i+1, wBad.Code, wBad.Header().Get("Kman-Session"))
		}
	}
	wRL := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"initial-operator-pw"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if wRL.Code != http.StatusTooManyRequests || wRL.Header().Get("Retry-After") != "1" {
		t.Fatalf("rate limited login = %d, Retry-After=%q, body=%s", wRL.Code, wRL.Header().Get("Retry-After"), wRL.Body.String())
	}
	if code, _ := decodeAPIError(t, wRL.Body.Bytes()); code != "rate_limited" {
		t.Errorf("rate limit code = %q, want rate_limited", code)
	}

	in.advance(time.Second)

	// Remembered login sets 30-day MaxAge and Clear-Site-Data; non-remembered sets MaxAge 0.
	wRem := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"initial-operator-pw","remember":true}`, map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"User-Agent":     "Firefox/133.0",
	})
	if wRem.Code != http.StatusOK || wRem.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Fatalf("remembered login = %d, Clear-Site-Data=%q, body=%s", wRem.Code, wRem.Header().Get("Clear-Site-Data"), wRem.Body.String())
	}
	s2Cookie := wRem.Result().Cookies()[0]
	if s2Cookie.MaxAge != 30*24*3600 {
		t.Errorf("remembered MaxAge = %d, want %d", s2Cookie.MaxAge, 30*24*3600)
	}

	wStd := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"initial-operator-pw","remember":false}`, map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"User-Agent":     "curl/8.5.0",
	})
	if wStd.Code != http.StatusOK {
		t.Fatalf("standard login = %d %s", wStd.Code, wStd.Body.String())
	}
	s3Cookie := wStd.Result().Cookies()[0]
	if s3Cookie.MaxAge != 0 {
		t.Errorf("non-remembered MaxAge = %d, want 0", s3Cookie.MaxAge)
	}

	// List sessions marks current session accurately.
	wList := in.req("GET", testOrigin+"/ui/api/auth/sessions", "", map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wList.Code != http.StatusOK {
		t.Fatalf("GET sessions = %d %s", wList.Code, wList.Body.String())
	}
	var list admin.BrowserSessionList
	if err := json.Unmarshal(wList.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Sessions) != 3 {
		t.Fatalf("sessions count = %d, want 3", len(list.Sessions))
	}
	var s1ID, s2ID string
	for _, s := range list.Sessions {
		if s.Current {
			s2ID = s.ID
		} else if !s.Remembered && s.Client == "none" {
			s1ID = s.ID
		}
	}
	if s2ID == "" || s1ID == "" {
		t.Fatalf("could not identify sessions from %+v", list.Sessions)
	}

	// Password change requires step-up elevation first.
	wNoSU := in.req("POST", testOrigin+"/ui/api/auth/password", `{"current_password":"initial-operator-pw","new_password":"rotated-operator-pw"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wNoSU.Code != http.StatusForbidden {
		t.Fatalf("password change without step-up = %d %s, want 403", wNoSU.Code, wNoSU.Body.String())
	}
	if code, _ := decodeAPIError(t, wNoSU.Body.Bytes()); code != "step_up_required" {
		t.Errorf("password change code = %q, want step_up_required", code)
	}

	// Wrong step-up password returns 401 WITHOUT Kman-Session: ended.
	wWrongSU := in.req("POST", testOrigin+"/ui/api/auth/step-up", `{"password":"wrong-password"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wWrongSU.Code != http.StatusUnauthorized || wWrongSU.Header().Get("Kman-Session") != "" {
		t.Fatalf("wrong step-up = %d, Kman-Session=%q", wWrongSU.Code, wWrongSU.Header().Get("Kman-Session"))
	}

	// Correct step-up grants 5-minute elevation and unlocks protected /ui/api/v1/* + password change.
	wSU := in.req("POST", testOrigin+"/ui/api/auth/step-up", `{"password":"initial-operator-pw"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wSU.Code != http.StatusOK {
		t.Fatalf("step-up = %d %s", wSU.Code, wSU.Body.String())
	}
	var suResp struct {
		Session admin.BrowserSession `json:"session"`
	}
	if err := json.Unmarshal(wSU.Body.Bytes(), &suResp); err != nil {
		t.Fatal(err)
	}
	if !suResp.Session.Current || suResp.Session.ElevatedUntil == nil {
		t.Fatalf("step-up session = %+v", suResp.Session)
	}

	wTok := in.req("POST", testOrigin+"/ui/api/v1/admin-tokens", `{"name":"ci-token"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wTok.Code != http.StatusCreated {
		t.Fatalf("elevated createAdminToken = %d %s", wTok.Code, wTok.Body.String())
	}

	// Password change succeeds while elevated and revokes OTHER sessions (s1, s3), keeping s2 alive.
	wPw := in.req("POST", testOrigin+"/ui/api/auth/password", `{"current_password":"initial-operator-pw","new_password":"rotated-operator-pw"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wPw.Code != http.StatusOK {
		t.Fatalf("password change = %d %s", wPw.Code, wPw.Body.String())
	}
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, s1Cookie); w.Code != http.StatusUnauthorized || w.Header().Get("Kman-Session") != "ended" {
		t.Errorf("s1 after password change = %d, want 401 ended", w.Code)
	}
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, s3Cookie); w.Code != http.StatusUnauthorized || w.Header().Get("Kman-Session") != "ended" {
		t.Errorf("s3 after password change = %d, want 401 ended", w.Code)
	}
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, s2Cookie); w.Code != http.StatusOK {
		t.Errorf("s2 after password change = %d, want 200", w.Code)
	}

	// Step-up elevation expires after 5 minutes.
	in.advance(5 * time.Minute)
	wExpiredSU := in.req("POST", testOrigin+"/ui/api/v1/admin-tokens", `{"name":"after-5m"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wExpiredSU.Code != http.StatusForbidden {
		t.Errorf("after 5m step-up expiry = %d, want 403", wExpiredSU.Code)
	}

	// Create another session with new password, revoke one via DELETE /sessions/{id}, then revoke-all, then test logout.
	wNewLogin := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"rotated-operator-pw"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if wNewLogin.Code != http.StatusOK {
		t.Fatalf("login with new password = %d %s", wNewLogin.Code, wNewLogin.Body.String())
	}
	s4Cookie := wNewLogin.Result().Cookies()[0]
	var s4Resp admin.CreatedBrowserSession
	_ = json.Unmarshal(wNewLogin.Body.Bytes(), &s4Resp)

	wDel := in.req("DELETE", testOrigin+"/ui/api/auth/sessions/"+s4Resp.Session.ID, "", map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wDel.Code != http.StatusOK {
		t.Fatalf("DELETE session = %d %s", wDel.Code, wDel.Body.String())
	}
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, s4Cookie); w.Code != http.StatusUnauthorized {
		t.Errorf("s4 after DELETE = %d, want 401", w.Code)
	}
	if wDelMissing := in.req("DELETE", testOrigin+"/ui/api/auth/sessions/"+s4Resp.Session.ID, "", map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie); wDelMissing.Code != http.StatusNotFound {
		t.Errorf("second DELETE session = %d, want 404", wDelMissing.Code)
	}

	// Revoke all clears cookie & Clear-Site-Data and ends s2.
	wRevAll := in.req("POST", testOrigin+"/ui/api/auth/sessions/revoke-all", "", map[string]string{"Sec-Fetch-Site": "same-origin"}, s2Cookie)
	if wRevAll.Code != http.StatusOK || wRevAll.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Fatalf("revoke-all = %d, Clear-Site-Data=%q, body=%s", wRevAll.Code, wRevAll.Header().Get("Clear-Site-Data"), wRevAll.Body.String())
	}
	if cs := wRevAll.Result().Cookies(); len(cs) != 1 || cs[0].MaxAge >= 0 {
		t.Errorf("revoke-all cookie = %+v, want MaxAge < 0", cs)
	}
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, s2Cookie); w.Code != http.StatusUnauthorized || w.Header().Get("Kman-Session") != "ended" {
		t.Errorf("s2 after revoke-all = %d, want 401 ended", w.Code)
	}

	// Logout clears cookie & Clear-Site-Data and ends session.
	wL := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"rotated-operator-pw"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	s5Cookie := wL.Result().Cookies()[0]
	wOut := in.req("POST", testOrigin+"/ui/api/auth/logout", "", map[string]string{"Sec-Fetch-Site": "same-origin"}, s5Cookie)
	if wOut.Code != http.StatusOK || wOut.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Fatalf("logout = %d, Clear-Site-Data=%q", wOut.Code, wOut.Header().Get("Clear-Site-Data"))
	}
	if cs := wOut.Result().Cookies(); len(cs) != 1 || cs[0].MaxAge >= 0 {
		t.Errorf("logout cookie = %+v, want MaxAge < 0", cs)
	}
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, s5Cookie); w.Code != http.StatusUnauthorized || w.Header().Get("Kman-Session") != "ended" {
		t.Errorf("s5 after logout = %d, want 401 ended", w.Code)
	}
}

func TestUIAPIHTTPSOriginRequiresHTTPSOriginHeaderOnMutations(t *testing.T) {
	const httpsOrigin = "https://dashboard.example"
	in := newUIInstall(t, httpsOrigin, false)
	tok, err := in.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	// Backend receives plain HTTP from reverse proxy (r.TLS == nil).
	for _, badOrigin := range []string{"", "http://dashboard.example"} {
		w := in.req("POST", "http://dashboard.example/ui/api/auth/setup/"+tok.Token, `{"password":"https-password-123"}`, map[string]string{
			"Origin":         badOrigin,
			"Sec-Fetch-Site": "same-origin",
		})
		if w.Code != http.StatusForbidden {
			t.Errorf("HTTP mutation with Origin=%q = %d, want 403", badOrigin, w.Code)
		}
	}
	wOK := in.req("POST", "http://dashboard.example/ui/api/auth/setup/"+tok.Token, `{"password":"https-password-123"}`, map[string]string{
		"Origin":         "https://dashboard.example",
		"Sec-Fetch-Site": "same-origin",
	})
	if wOK.Code != http.StatusOK {
		t.Fatalf("HTTPS Origin setup = %d %s", wOK.Code, wOK.Body.String())
	}
	cs := wOK.Result().Cookies()
	if len(cs) != 1 || cs[0].Name != "__Host-kman_session_443" || !cs[0].Secure {
		t.Errorf("HTTPS cookie = %+v", cs)
	}
}

func TestUIAPIBackupPruneDuplicateCookiesAndMountHelper(t *testing.T) {
	in := newUIInstall(t, testOrigin, false)
	tok, err := in.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	wSetup := in.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"correct-horse-battery"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if wSetup.Code != http.StatusOK {
		t.Fatalf("setup = %d", wSetup.Code)
	}
	cookie := wSetup.Result().Cookies()[0]

	// Mount a step-up-protected /ui/api/system/restore-like handler using RequireStepUp + BrowserSessionFromContext.
	sysMux := http.NewServeMux()
	sysMux.Handle("POST /ui/api/system/restore", in.ui.RequireStepUp(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sess, ok := dashboard.BrowserSessionFromContext(r.Context())
		if !ok || sess.ID == "" {
			http.Error(w, "missing session", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"ok":true}`)
	})))
	in.ui.MountUIAPI("/ui/api/system", sysMux)

	// Un-elevated -> 403 step_up_required.
	if w := in.req("POST", testOrigin+"/ui/api/system/restore", `{}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, cookie); w.Code != http.StatusForbidden {
		t.Fatalf("mounted system restore before step-up = %d, want 403", w.Code)
	}

	// Step-up unlocks /ui/api/system/restore, /ui/api/v1/backup, and /ui/api/v1/prune.
	if w := in.req("POST", testOrigin+"/ui/api/auth/step-up", `{"password":"correct-horse-battery"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, cookie); w.Code != http.StatusOK {
		t.Fatalf("step-up = %d", w.Code)
	}
	if w := in.req("POST", testOrigin+"/ui/api/system/restore", `{}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, cookie); w.Code != http.StatusOK {
		t.Fatalf("mounted system restore after step-up = %d %s", w.Code, w.Body.String())
	}
	wBk := in.req("POST", testOrigin+"/ui/api/v1/backup", "", map[string]string{"Sec-Fetch-Site": "same-origin"}, cookie)
	if wBk.Code != http.StatusOK || wBk.Header().Get("Content-Type") != "application/octet-stream" || wBk.Body.Len() == 0 {
		t.Fatalf("backup = %d ct=%q len=%d", wBk.Code, wBk.Header().Get("Content-Type"), wBk.Body.Len())
	}
	wPr := in.req("POST", testOrigin+"/ui/api/v1/prune", `{"before":"2026-11-01T00:00:00Z"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, cookie)
	if wPr.Code != http.StatusOK {
		t.Fatalf("prune = %d %s", wPr.Code, wPr.Body.String())
	}

	// Verify RequiresStepUp exact operation table.
	for _, op := range []string{"createAdminToken", "rotateAdminToken", "revokeAdminToken", "updateUpstream", "syncUpstream", "removeUpstream", "updateCredential", "removeCredential", "createBackup", "pruneData"} {
		if !dashboard.RequiresStepUp(op) {
			t.Errorf("RequiresStepUp(%q) = false, want true", op)
		}
	}
	for _, op := range []string{"listKeys", "createKey", "updateSettings", "compromiseCredential", "whoami"} {
		if dashboard.RequiresStepUp(op) {
			t.Errorf("RequiresStepUp(%q) = true, want false", op)
		}
	}

	// Duplicate cookie cap (8): 7 fakes + valid succeeds; 8 fakes + valid fails 401 ended.
	fake := &http.Cookie{Name: cookie.Name, Value: strings.Repeat("A", 43)}
	seven := []*http.Cookie{fake, fake, fake, fake, fake, fake, fake, cookie}
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, seven...); w.Code != http.StatusOK {
		t.Errorf("7 fake cookies + valid = %d, want 200", w.Code)
	}
	eight := append([]*http.Cookie{fake}, seven...)
	if w := in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, eight...); w.Code != http.StatusUnauthorized || w.Header().Get("Kman-Session") != "ended" {
		t.Errorf("8 fake cookies + valid = %d, Kman-Session=%q, want 401 ended", w.Code, w.Header().Get("Kman-Session"))
	}
}

func TestUIAPIDemoLoginEndpoint(t *testing.T) {
	in := newUIInstall(t, testOrigin, false)
	// Non-demo install refuses POST /ui/api/auth/demo with 404.
	if w := in.req("POST", testOrigin+"/ui/api/auth/demo", "", map[string]string{"Sec-Fetch-Site": "same-origin"}); w.Code != http.StatusNotFound {
		t.Fatalf("non-demo POST /ui/api/auth/demo = %d, want 404", w.Code)
	}

	// Demo install enforces CSRF, issues cookie, and returns authenticated demo status.
	demoSvc := admin.New(admin.Options{
		Store: in.db,
		Now:   in.clock,
		Demo:  true,
	})
	origin, err := dashboard.ParseOrigin(testOrigin, false)
	if err != nil {
		t.Fatal(err)
	}
	demoUI := dashboard.New(origin, demoSvc, dashboard.Options{
		Now:  in.clock,
		Demo: &dashboard.Demo{ConfigDir: t.TempDir()},
	})
	t.Cleanup(demoUI.Close)
	h := demoUI.Wrap(http.NotFoundHandler())

	// Cross-site attempt is refused with 403.
	rCross := httptest.NewRequest("POST", testOrigin+"/ui/api/auth/demo", nil)
	rCross.Header.Set("Sec-Fetch-Site", "cross-site")
	wCross := httptest.NewRecorder()
	h.ServeHTTP(wCross, rCross)
	if wCross.Code != http.StatusForbidden {
		t.Fatalf("cross-site demo login = %d, want 403", wCross.Code)
	}

	// Same-origin succeeds with Clear-Site-Data and session cookie.
	rOK := httptest.NewRequest("POST", testOrigin+"/ui/api/auth/demo", nil)
	rOK.Header.Set("Sec-Fetch-Site", "same-origin")
	rOK.Header.Set("Origin", testOrigin)
	wOK := httptest.NewRecorder()
	h.ServeHTTP(wOK, rOK)
	if wOK.Code != http.StatusOK || wOK.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Fatalf("demo login = %d CSD=%q %s", wOK.Code, wOK.Header().Get("Clear-Site-Data"), wOK.Body.String())
	}
	cs := wOK.Result().Cookies()
	if len(cs) != 1 || cs[0].Value == "" {
		t.Fatalf("demo login cookies = %+v", cs)
	}

	rStatus := httptest.NewRequest("GET", testOrigin+"/ui/api/auth/status", nil)
	rStatus.AddCookie(cs[0])
	wStatus := httptest.NewRecorder()
	h.ServeHTTP(wStatus, rStatus)
	var st struct {
		Authenticated bool `json:"authenticated"`
		Demo          bool `json:"demo"`
	}
	_ = json.Unmarshal(wStatus.Body.Bytes(), &st)
	if !st.Authenticated || !st.Demo {
		t.Fatalf("demo status after login = %+v (%s)", st, wStatus.Body.String())
	}
}

func TestUIAPIDashboardLogsNoSecrets(t *testing.T) {
	in := newUIInstall(t, testOrigin, false)
	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	origin, err := dashboard.ParseOrigin(testOrigin, false)
	if err != nil {
		t.Fatal(err)
	}
	in.ui = dashboard.New(origin, in.svc, dashboard.Options{Log: log, Now: in.clock})
	v1 := adminapi.HandlerWith("/ui/api/v1", in.svc, log, func(w http.ResponseWriter, r *http.Request, info adminapi.RouteInfo) (context.Context, bool) {
		return in.ui.AuthorizeUIAPIRoute(w, r, info.ID)
	})
	in.ui.MountUIAPI("/ui/api/v1", v1)
	in.h = in.ui.Wrap(adminapi.Handler(in.svc, log))

	const opPassword = "super-secret-operator-pw-999"
	tok, err := in.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	in.req("GET", testOrigin+"/ui/setup/"+tok.Token, "", nil)
	wSetup := in.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"`+opPassword+`"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if wSetup.Code != http.StatusOK {
		t.Fatalf("setup = %d %s", wSetup.Code, wSetup.Body.String())
	}
	cookie := wSetup.Result().Cookies()[0]

	in.req("POST", testOrigin+"/ui/api/auth/step-up", `{"password":"wrong-stepup-secret-111"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, cookie)
	in.req("POST", testOrigin+"/ui/api/auth/step-up", `{"password":"`+opPassword+`"}`, map[string]string{"Sec-Fetch-Site": "same-origin"}, cookie)
	in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"wrong-login-secret-222"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"`+opPassword+`"}`, map[string]string{"Sec-Fetch-Site": "same-origin"})
	in.req("GET", testOrigin+"/ui/api/v1/keys", "", nil, cookie)
	in.req("GET", testOrigin+"/sw.js", "", map[string]string{"Service-Worker": "script"})

	logged := logBuf.String()
	for _, secret := range []string{tok.Token, opPassword, "wrong-stepup-secret-111", "wrong-login-secret-222", cookie.Value, in.owner} {
		if strings.Contains(logged, secret) {
			t.Errorf("dashboard log leaked secret %q:\n%s", secret, logged)
		}
	}
}
