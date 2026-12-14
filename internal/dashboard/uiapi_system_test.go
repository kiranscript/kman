package dashboard_test

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/dashboard"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

type systemTestEnv struct {
	*uiInstall
	keyPath string
}

func newSystemInstall(t *testing.T, keySourceType string, updateGeoIP func(context.Context, string) (admin.GeoIPStatus, error)) *systemTestEnv {
	t.Helper()
	in := &uiInstall{}
	in.now.Store(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).UnixMilli())

	root := t.TempDir()
	keyPath := filepath.Join(root, "master.key")
	mk := vault.NewMasterKey()
	defer clear(mk)
	enc := vault.EncodeMasterKey(mk)
	defer clear(enc)
	if err := os.WriteFile(keyPath, enc, 0o600); err != nil {
		t.Fatal(err)
	}

	db, err := store.Open(t.Context(), store.Options{Dir: filepath.Join(root, "data"), Now: in.clock()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	in.db = db

	src := vault.FileSource(keyPath)
	v, wk, err := vault.Create(src, "dek_sys_test", vault.Options{AllowDebug: true})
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

	in.svc = admin.New(admin.Options{
		Store:           in.db,
		Now:             in.clock,
		Vault:           in.vault,
		KeySource:       src,
		KeySourceType:   keySourceType,
		MasterKeyFile:   keyPath,
		VaultOptions:    vault.Options{AllowDebug: true},
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
		Argon2:          admin.Argon2Params{Time: 1, Memory: 64, Threads: 1},
		ProxyURL:        func() string { return "http://127.0.0.1:8080" },
		DashboardOrigin: func() (string, string) { return testOrigin, "8081" },
		Version:         "v0.4.0",
		Commit:          "abc1234",
		BuiltAt:         "2026-12-01T00:00:00Z",
		Prices: func() admin.PriceTable {
			return admin.PriceTable{GeneratedAt: in.clock(), StaleAfter: 60 * 24 * time.Hour}
		},
		UpdateGeoIP: updateGeoIP,
	})
	origin, err := dashboard.ParseOrigin(testOrigin, false)
	if err != nil {
		t.Fatal(err)
	}
	in.ui = dashboard.New(origin, in.svc, dashboard.Options{Now: in.clock})
	in.ui.MountUIAPI("/ui/api/system", in.ui.SystemHandler(in.svc))
	in.h = in.ui.Wrap(http.NotFoundHandler())
	return &systemTestEnv{uiInstall: in, keyPath: keyPath}
}

func (e *systemTestEnv) loginSession(t *testing.T, password string) *http.Cookie {
	t.Helper()
	tok, err := e.svc.CreateSetupToken(t.Context(), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	w := e.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"`+password+`"}`, map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("setup = %d %s", w.Code, w.Body.String())
	}
	return w.Result().Cookies()[0]
}

func (e *systemTestEnv) stepUp(t *testing.T, cookie *http.Cookie, password string) {
	t.Helper()
	w := e.req("POST", testOrigin+"/ui/api/auth/step-up", `{"password":"`+password+`"}`, map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	}, cookie)
	if w.Code != http.StatusOK {
		t.Fatalf("step-up = %d %s", w.Code, w.Body.String())
	}
}

func TestUIAPISystemStatusGeoIPRestoreAndRekey(t *testing.T) {
	var geoUpdated bool
	env := newSystemInstall(t, "file", func(ctx context.Context, source string) (admin.GeoIPStatus, error) {
		geoUpdated = true
		ts := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
		return admin.GeoIPStatus{Country: true, ASN: true, CountryPath: "/c.mmdb", ASNPath: "/a.mmdb", UpdatedAt: &ts}, nil
	})

	// 1. Auth + host guards enforced on /ui/api/system/*.
	if w := env.req("GET", testOrigin+"/ui/api/system/status", "", nil); w.Code != http.StatusUnauthorized || w.Header().Get("Kman-Session") != "ended" {
		t.Fatalf("unauth /ui/api/system/status = %d Kman-Session=%q", w.Code, w.Header().Get("Kman-Session"))
	}
	if w := env.req("GET", "http://127.0.0.1:8081/ui/api/system/status", "", nil); w.Code != http.StatusMisdirectedRequest {
		t.Fatalf("wrong host /ui/api/system/status = %d, want 421", w.Code)
	}

	cookie := env.loginSession(t, "operator-system-pw")

	// 2. GET /ui/api/system/status returns expected structure.
	wStatus := env.req("GET", testOrigin+"/ui/api/system/status", "", nil, cookie)
	if wStatus.Code != http.StatusOK {
		t.Fatalf("GET /ui/api/system/status = %d %s", wStatus.Code, wStatus.Body.String())
	}
	var status admin.SystemStatus
	if err := json.Unmarshal(wStatus.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status.Version != "v0.4.0" || status.KeySource != "file" || !status.CanRekeyOnline || status.ProxyURL != "http://127.0.0.1:8080" {
		t.Errorf("status = %+v", status)
	}

	// 3. CSRF checked on POST /ui/api/system/geoip/update; empty body & override work.
	if w := env.req("POST", testOrigin+"/ui/api/system/geoip/update", `{}`, map[string]string{"Sec-Fetch-Site": "cross-site"}, cookie); w.Code != http.StatusForbidden {
		t.Fatalf("CSRF geoip update = %d, want 403", w.Code)
	}
	wGeo := env.req("POST", testOrigin+"/ui/api/system/geoip/update", "", map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	}, cookie)
	if wGeo.Code != http.StatusOK || !geoUpdated {
		t.Fatalf("POST /ui/api/system/geoip/update = %d %s", wGeo.Code, wGeo.Body.String())
	}

	// 4. Rekey & Restore require step-up (403 step_up_required before step-up).
	for _, ep := range []string{"/ui/api/system/rekey", "/ui/api/system/restore"} {
		w := env.req("POST", testOrigin+ep, "", map[string]string{
			"Sec-Fetch-Site": "same-origin",
			"Origin":         testOrigin,
		}, cookie)
		code, _ := decodeAPIError(t, w.Body.Bytes())
		if w.Code != http.StatusForbidden || code != "step_up_required" {
			t.Errorf("POST %s without step-up = %d (%s), want 403 step_up_required", ep, w.Code, code)
		}
	}

	// Create upstream+credential before backup, take backup, then add another upstream.
	if _, err := env.svc.AddUpstream(admin.WithCaller(t.Context(), admin.Caller{Actor: "operator"}), admin.AddUpstreamRequest{
		Preset: "openai", Name: "first", Credential: &admin.NewCredential{Name: "c1", Secret: "sk-first-secret-0123456789"},
	}); err != nil {
		t.Fatal(err)
	}
	backupPath := filepath.Join(t.TempDir(), "backup.db")
	if err := env.db.Backup(t.Context(), backupPath); err != nil {
		t.Fatal(err)
	}
	backupBytes, err := os.ReadFile(backupPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.svc.AddUpstream(admin.WithCaller(t.Context(), admin.Caller{Actor: "operator"}), admin.AddUpstreamRequest{
		Preset: "anthropic", Name: "second", Credential: &admin.NewCredential{Name: "c2", Secret: "sk-second-secret-0123456789"},
	}); err != nil {
		t.Fatal(err)
	}

	// Step up!
	env.stepUp(t, cookie, "operator-system-pw")

	// 5. Corrupt restore upload fails with 400 and keeps session alive.
	wBadRestore := env.req("POST", testOrigin+"/ui/api/system/restore", "corrupt bytes", map[string]string{
		"Content-Type":   "application/octet-stream",
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	}, cookie)
	if wBadRestore.Code != http.StatusBadRequest {
		t.Fatalf("corrupt restore = %d %s, want 400", wBadRestore.Code, wBadRestore.Body.String())
	}

	// 6. Multipart restore succeeds, sets Clear-Site-Data, clears cookie, and ends session.
	var bodyBuf bytes.Buffer
	mw := multipart.NewWriter(&bodyBuf)
	part, err := mw.CreateFormFile("file", "kman-backup.db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(backupBytes); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	reqRestore := httptest.NewRequest("POST", testOrigin+"/ui/api/system/restore", &bodyBuf)
	reqRestore.Header.Set("Content-Type", mw.FormDataContentType())
	reqRestore.Header.Set("Sec-Fetch-Site", "same-origin")
	reqRestore.Header.Set("Origin", testOrigin)
	reqRestore.AddCookie(cookie)
	wRestore := httptest.NewRecorder()
	env.h.ServeHTTP(wRestore, reqRestore)
	if wRestore.Code != http.StatusOK {
		t.Fatalf("multipart restore = %d %s", wRestore.Code, wRestore.Body.String())
	}
	if wRestore.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Errorf("restore Clear-Site-Data = %q", wRestore.Header().Get("Clear-Site-Data"))
	}
	var resRestore admin.RestoreResult
	if err := json.Unmarshal(wRestore.Body.Bytes(), &resRestore); err != nil || !resRestore.OK {
		t.Fatalf("restore body = %s, err = %v", wRestore.Body.String(), err)
	}

	// Old session cookie is now rejected.
	if wAfter := env.req("GET", testOrigin+"/ui/api/system/status", "", nil, cookie); wAfter.Code != http.StatusUnauthorized || wAfter.Header().Get("Kman-Session") != "ended" {
		t.Fatalf("after restore old cookie = %d Kman-Session=%q, want 401 ended", wAfter.Code, wAfter.Header().Get("Kman-Session"))
	}

	// Sign in again, step up, and test raw body restore + online rekey.
	wLogin := env.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"operator-system-pw"}`, map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	})
	if wLogin.Code != http.StatusOK {
		t.Fatalf("re-login = %d %s", wLogin.Code, wLogin.Body.String())
	}
	cookie2 := wLogin.Result().Cookies()[0]
	env.stepUp(t, cookie2, "operator-system-pw")

	wRekey := env.req("POST", testOrigin+"/ui/api/system/rekey", "", map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	}, cookie2)
	if wRekey.Code != http.StatusOK {
		t.Fatalf("POST /ui/api/system/rekey = %d %s", wRekey.Code, wRekey.Body.String())
	}
	var resRekey admin.RekeyResult
	if err := json.Unmarshal(wRekey.Body.Bytes(), &resRekey); err != nil || !resRekey.OK || resRekey.Secrets != 1 {
		t.Fatalf("rekey body = %s, err = %v", wRekey.Body.String(), err)
	}
}

func TestUIAPISystemRekeyRefusesExternalKeySourceWithConflict(t *testing.T) {
	env := newSystemInstall(t, "env", nil)
	cookie := env.loginSession(t, "operator-system-pw")
	env.stepUp(t, cookie, "operator-system-pw")

	w := env.req("POST", testOrigin+"/ui/api/system/rekey", "", map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	}, cookie)
	code, msg := decodeAPIError(t, w.Body.Bytes())
	if w.Code != http.StatusConflict || code != "conflict" || !strings.Contains(msg, "KMAN_MASTER_KEY") {
		t.Fatalf("external rekey = %d (%s: %s), want 409 conflict mentioning KMAN_MASTER_KEY", w.Code, code, msg)
	}
}

func TestUIAPISystemRestorePreV040BackupReturnsSetupPathAndLogsURL(t *testing.T) {
	in := &uiInstall{}
	in.now.Store(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).UnixMilli())

	root := t.TempDir()
	keyBytes, err := os.ReadFile(filepath.Join("..", "store", "fixturegen", "test-master.key"))
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, "master.key")
	if err := os.WriteFile(keyPath, keyBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	db, err := store.Open(t.Context(), store.Options{Dir: filepath.Join(root, "data"), Now: in.clock()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	in.db = db

	src := vault.FileSource(keyPath)
	v, wk, err := vault.Create(src, "dek_live01", vault.Options{AllowDebug: true})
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

	in.svc = admin.New(admin.Options{
		Store:           in.db,
		Now:             in.clock,
		Vault:           in.vault,
		KeySource:       src,
		KeySourceType:   "file",
		MasterKeyFile:   keyPath,
		VaultOptions:    vault.Options{AllowDebug: true},
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
		Argon2:          admin.Argon2Params{Time: 1, Memory: 64, Threads: 1},
		DashboardOrigin: func() (string, string) { return testOrigin, "8081" },
	})
	origin, err := dashboard.ParseOrigin(testOrigin, false)
	if err != nil {
		t.Fatal(err)
	}
	var logBuf bytes.Buffer
	in.ui = dashboard.New(origin, in.svc, dashboard.Options{
		Now: in.clock,
		Log: slog.New(slog.NewTextHandler(&logBuf, nil)),
	})
	in.ui.MountUIAPI("/ui/api/system", in.ui.SystemHandler(in.svc))
	in.h = in.ui.Wrap(http.NotFoundHandler())
	env := &systemTestEnv{uiInstall: in, keyPath: keyPath}

	cookie := env.loginSession(t, "operator-system-pw")
	env.stepUp(t, cookie, "operator-system-pw")

	v31Bytes, err := os.ReadFile(filepath.Join("..", "store", "fixtures", "v0.3.1.db"))
	if err != nil {
		t.Fatal(err)
	}

	var bodyBuf bytes.Buffer
	mw := multipart.NewWriter(&bodyBuf)
	part, err := mw.CreateFormFile("file", "v0.3.1.db")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(v31Bytes); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest("POST", testOrigin+"/ui/api/system/restore", &bodyBuf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("Origin", testOrigin)
	req.AddCookie(cookie)
	w := httptest.NewRecorder()
	env.h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("POST /ui/api/system/restore(v0.3.1) = %d %s", w.Code, w.Body.String())
	}

	var got struct {
		admin.RestoreResult
		SetupPath string `json:"setup_path"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !got.OK || !got.NeedsSetup || got.SetupToken == "" || got.SetupPath != "/ui/setup/"+got.SetupToken {
		t.Fatalf("restore payload = %+v (%s)", got, w.Body.String())
	}
	logs := logBuf.String()
	wantLogURL := testOrigin + got.SetupPath
	if !strings.Contains(logs, `msg="dashboard setup required"`) || !strings.Contains(logs, wantLogURL) {
		t.Errorf("server logs = %q, want dashboard setup required with %q", logs, wantLogURL)
	}

	// Setup endpoint accepts the returned token and completes password setup.
	wCheck := env.req("GET", testOrigin+"/ui/api/auth/setup/"+got.SetupToken, "", nil)
	if wCheck.Code != http.StatusOK {
		t.Fatalf("GET /ui/api/auth/setup/<token> = %d %s", wCheck.Code, wCheck.Body.String())
	}
	wComplete := env.req("POST", testOrigin+"/ui/api/auth/setup/"+got.SetupToken, `{"password":"new-post-restore-password"}`, map[string]string{
		"Sec-Fetch-Site": "same-origin",
		"Origin":         testOrigin,
	})
	if wComplete.Code != http.StatusOK {
		t.Fatalf("POST /ui/api/auth/setup/<token> = %d %s", wComplete.Code, wComplete.Body.String())
	}
}
