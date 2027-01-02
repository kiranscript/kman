package main

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

func newDashClient(t *testing.T, adminURL string) (client *http.Client, dashBase, dialAddr, port string) {
	t.Helper()
	u, err := url.Parse(adminURL)
	if err != nil {
		t.Fatal(err)
	}
	port = u.Port()
	dashBase = "http://kman.localhost:" + port
	dialAddr = u.Host
	jar, _ := cookiejar.New(nil)
	client = &http.Client{
		Timeout: 10 * time.Second,
		Jar:     jar,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, dialAddr)
			},
		},
	}
	return client, dashBase, dialAddr, port
}

func doDashJSON(t *testing.T, client *http.Client, dashBase, method, path, body string) (*http.Response, []byte) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, dashBase+path, rd)
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("Origin", dashBase)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, b
}

func serveHomeWithExtras(t *testing.T, s *sys, extra string, extras serveExtras, before func(rekeyHome)) *served {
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
		done <- serveWith(ctx, s, slog.New(slog.NewTextHandler(&logs, nil)), h.config, vault.Options{AllowDebug: true}, extras)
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
		am = adminAddr.FindStringSubmatch(logs.String())
		pm = proxyAddr.FindStringSubmatch(logs.String())
		if am != nil && pm != nil {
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
	return &served{home: h, proxy: "http://" + pm[1], admin: "http://" + am[1], token: token, http: &http.Client{Timeout: 5 * time.Second}, stop: stop}
}

func TestServeSystemGeoIPHotReloadUpdatesGatewayWithoutRestart(t *testing.T) {
	fake := newDBIPFake(t)
	fake.serveBoth(t, "2026-11")

	var setupToken string
	s, _, _ := testSys(t, nil) // clock: 2026-11-04
	sv := serveHomeWithExtras(t, s, "trusted_proxies:\n  - 127.0.0.1/32\n", serveExtras{flushEvery: 25 * time.Millisecond}, func(h rekeyHome) {
		h.withService(t, vault.FileSource(h.keyFile()), func(ctx context.Context, svc *admin.Service) {
			tok, err := svc.CreateSetupToken(ctx, admin.SetupPurposeSetup)
			if err != nil {
				t.Fatal(err)
			}
			setupToken = tok.Token
		})
	})

	client, dashBase, _, _ := newDashClient(t, sv.admin)
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupToken, `{"password":"serve-geoip-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("setup = %d %s", resp.StatusCode, body)
	}

	// Before GeoIP update: status reports unloaded, country lock refused.
	respSt, bodySt := doDashJSON(t, client, dashBase, "GET", "/ui/api/system/status", "")
	if respSt.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/system/status = %d %s", respSt.StatusCode, bodySt)
	}
	var stBefore admin.SystemStatus
	if err := json.Unmarshal(bodySt, &stBefore); err != nil {
		t.Fatal(err)
	}
	if stBefore.GeoIP.Country || stBefore.GeoIP.ASN || !stBefore.CanRekeyOnline || stBefore.KeySource != "file" {
		t.Fatalf("initial system status = %+v", stBefore)
	}
	if respLock, _ := doDashJSON(t, client, dashBase, "POST", "/ui/api/v1/keys", `{"name":"locked-before","upstream":"openai","policy":{"allowed_countries":["US"]}}`); respLock.StatusCode != http.StatusBadRequest {
		t.Fatalf("country-locked key before GeoIP = %d, want 400", respLock.StatusCode)
	}

	// Trigger GeoIP hot-reload against fake DB-IP server.
	respUpd, bodyUpd := doDashJSON(t, client, dashBase, "POST", "/ui/api/system/geoip/update", `{"source":"`+fake.URL+`/free"}`)
	if respUpd.StatusCode != http.StatusOK {
		t.Fatalf("POST /ui/api/system/geoip/update = %d %s", respUpd.StatusCode, bodyUpd)
	}
	var geoAfter admin.GeoIPStatus
	if err := json.Unmarshal(bodyUpd, &geoAfter); err != nil {
		t.Fatal(err)
	}
	if !geoAfter.Country || !geoAfter.ASN || geoAfter.CountryPath == "" || geoAfter.ASNPath == "" || geoAfter.UpdatedAt == nil {
		t.Fatalf("geoAfter = %+v", geoAfter)
	}

	// Status reflects loaded databases immediately.
	_, bodySt2 := doDashJSON(t, client, dashBase, "GET", "/ui/api/system/status", "")
	var stAfter admin.SystemStatus
	_ = json.Unmarshal(bodySt2, &stAfter)
	if !stAfter.GeoIP.Country || !stAfter.GeoIP.ASN {
		t.Fatalf("status after update = %+v", stAfter.GeoIP)
	}

	// Country-locked key creation and gateway GeoIP lookups work with zero restart!
	mockUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"ok"}`)
	}))
	defer mockUp.Close()
	upURL, _ := url.Parse(mockUp.URL)
	_, bodyUp := doDashJSON(t, client, dashBase, "POST", "/ui/api/v1/upstreams",
		`{"name":"mock","host":"`+upURL.Hostname()+`","port":`+upURL.Port()+`,"tls":false,"path_allowlist":["* /**"],"credential":{"name":"c","secret":"sk-mock-secret-0123456789"}}`)
	if !strings.Contains(string(bodyUp), `"mock"`) {
		t.Fatalf("add mock upstream = %s", bodyUp)
	}
	respKey, bodyKey := doDashJSON(t, client, dashBase, "POST", "/ui/api/v1/keys",
		`{"name":"geo-app","upstream":"mock","policy":{"allowed_countries":["US"]}}`)
	if respKey.StatusCode != http.StatusCreated {
		t.Fatalf("create country-locked key after GeoIP hot-reload = %d %s", respKey.StatusCode, bodyKey)
	}
	var createdKey admin.CreatedKey
	_ = json.Unmarshal(bodyKey, &createdKey)

	// Allowed US IP succeeds through live gateway; non-US IP is refused.
	proxyReq := func(ip string) int {
		req, _ := http.NewRequest("GET", sv.proxy+"/v1/models", nil)
		req.Header.Set("Authorization", "Bearer "+string(createdKey.Secret))
		req.Header.Set("X-Forwarded-For", ip)
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := proxyReq("203.0.113.9"); code != http.StatusOK {
		t.Fatalf("proxy from US after GeoIP hot-reload = %d, want 200", code)
	}
	if code := proxyReq("198.51.100.9"); code != http.StatusForbidden {
		t.Fatalf("proxy from non-US after GeoIP hot-reload = %d, want 403", code)
	}

	// Verify event carries country & ASN (the 403 refusal may flush before the 200 request under -race).
	var evs admin.EventPage
	var sawCountryASN bool
	for range 100 {
		_, bodyEv := doDashJSON(t, client, dashBase, "GET", "/ui/api/v1/events?key="+createdKey.Key.ID, "")
		_ = json.Unmarshal(bodyEv, &evs)
		for _, e := range evs.Events {
			if e.Country == "US" && e.ASN == 64500 {
				sawCountryASN = true
				break
			}
		}
		if sawCountryASN {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !sawCountryASN {
		t.Fatalf("events did not record Country=US ASN=64500: %+v", evs.Events)
	}

	// Restart serve on the same config dir without editing kman.yaml: downloaded GeoIP persists!
	sv.stop()
	var logs syncBuffer
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()
	done2 := make(chan error, 1)
	go func() {
		done2 <- serve(ctx2, s, slog.New(slog.NewTextHandler(&logs, nil)), sv.home.config, vault.Options{AllowDebug: true})
	}()
	t.Cleanup(func() {
		cancel2()
		if err := <-done2; err != nil {
			t.Errorf("restarted serve: %v\n%s", err, logs.String())
		}
	})
	adminRe := regexp.MustCompile(`msg="admin listening" addr=(\S+)`)
	var newAdmin string
	for range 200 {
		if m := adminRe.FindStringSubmatch(logs.String()); m != nil {
			newAdmin = "http://" + m[1]
			break
		}
		select {
		case err := <-done2:
			t.Fatalf("restarted serve exited early: %v\n%s", err, logs.String())
		case <-time.After(20 * time.Millisecond):
		}
	}
	if newAdmin == "" {
		t.Fatalf("restarted serve never listened:\n%s", logs.String())
	}
	c2, db2, _, _ := newDashClient(t, newAdmin)
	if resp, body := doDashJSON(t, c2, db2, "POST", "/ui/api/auth/login", `{"password":"serve-geoip-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("login after restart = %d %s", resp.StatusCode, body)
	}
	_, bodySt3 := doDashJSON(t, c2, db2, "GET", "/ui/api/system/status", "")
	var stRestart admin.SystemStatus
	_ = json.Unmarshal(bodySt3, &stRestart)
	if !stRestart.GeoIP.Country || !stRestart.GeoIP.ASN {
		t.Fatalf("GeoIP did not persist across restart: %+v", stRestart.GeoIP)
	}
}

func TestServeSystemRestoreAndRekeyEndToEnd(t *testing.T) {
	mockUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer mockUp.Close()
	upURL, _ := url.Parse(mockUp.URL)

	var setupToken string
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "", func(h rekeyHome) {
		h.withService(t, vault.FileSource(h.keyFile()), func(ctx context.Context, svc *admin.Service) {
			tok, err := svc.CreateSetupToken(ctx, admin.SetupPurposeSetup)
			if err != nil {
				t.Fatal(err)
			}
			setupToken = tok.Token
		})
	})

	client, dashBase, dialAddr, port := newDashClient(t, sv.admin)
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupToken, `{"password":"serve-maint-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("setup = %d %s", resp.StatusCode, body)
	}
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/step-up", `{"password":"serve-maint-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("step-up = %d %s", resp.StatusCode, body)
	}

	// Add mock upstream + key before backup.
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/v1/upstreams",
		`{"name":"mock","host":"`+upURL.Hostname()+`","port":`+upURL.Port()+`,"tls":false,"path_allowlist":["* /**"],"credential":{"name":"c","secret":"sk-restore-secret-0123456789"}}`); resp.StatusCode != http.StatusCreated {
		t.Fatalf("add mock upstream = %d %s", resp.StatusCode, body)
	}
	respK1, bodyK1 := doDashJSON(t, client, dashBase, "POST", "/ui/api/v1/keys", `{"name":"k1","upstream":"mock"}`)
	if respK1.StatusCode != http.StatusCreated {
		t.Fatalf("create k1 = %d %s", respK1.StatusCode, bodyK1)
	}
	var k1 admin.CreatedKey
	_ = json.Unmarshal(bodyK1, &k1)

	// Download backup via UI API.
	respBk, backupBytes := doDashJSON(t, client, dashBase, "POST", "/ui/api/v1/backup", "")
	if respBk.StatusCode != http.StatusOK || len(backupBytes) == 0 {
		t.Fatalf("backup = %d len=%d", respBk.StatusCode, len(backupBytes))
	}

	// Mutate post-backup state: create k2.
	respK2, bodyK2 := doDashJSON(t, client, dashBase, "POST", "/ui/api/v1/keys", `{"name":"k2","upstream":"mock"}`)
	if respK2.StatusCode != http.StatusCreated {
		t.Fatalf("create k2 = %d %s", respK2.StatusCode, bodyK2)
	}
	var k2 admin.CreatedKey
	_ = json.Unmarshal(bodyK2, &k2)

	// Open an SSE stream on /ui/api/stream to observe session_ended on restore.
	var cookieHeader strings.Builder
	uDash, _ := url.Parse(dashBase)
	for i, c := range client.Jar.Cookies(uDash) {
		if i > 0 {
			cookieHeader.WriteString("; ")
		}
		cookieHeader.WriteString(c.Name + "=" + c.Value)
	}
	conn, err := net.Dial("tcp", dialAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, _ = conn.Write([]byte("GET /ui/api/stream HTTP/1.1\r\nHost: kman.localhost:" + port + "\r\nCookie: " + cookieHeader.String() + "\r\nSec-Fetch-Site: same-origin\r\n\r\n"))
	br := bufio.NewReader(conn)
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for line := ""; !strings.Contains(line, ": kman stream"); {
		if line, err = br.ReadString('\n'); err != nil {
			t.Fatalf("stream open: %v", err)
		}
	}

	// Upload multipart backup to /ui/api/system/restore.
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	part, _ := mw.CreateFormFile("file", "backup.db")
	_, _ = part.Write(backupBytes)
	_ = mw.Close()
	reqRestore, _ := http.NewRequest("POST", dashBase+"/ui/api/system/restore", &mp)
	reqRestore.Header.Set("Content-Type", mw.FormDataContentType())
	reqRestore.Header.Set("Sec-Fetch-Site", "same-origin")
	reqRestore.Header.Set("Origin", dashBase)
	respRestore, err := client.Do(reqRestore)
	if err != nil {
		t.Fatal(err)
	}
	restoreBody, _ := io.ReadAll(respRestore.Body)
	respRestore.Body.Close()
	if respRestore.StatusCode != http.StatusOK || respRestore.Header.Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Fatalf("restore = %d Clear-Site-Data=%q %s", respRestore.StatusCode, respRestore.Header.Get("Clear-Site-Data"), restoreBody)
	}

	// SSE stream receives event: session_ended.
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var sawSessionEnded bool
	for {
		line, err := br.ReadString('\n')
		if strings.Contains(line, "event: session_ended") {
			sawSessionEnded = true
			break
		}
		if err != nil {
			break
		}
	}
	if !sawSessionEnded {
		t.Fatal("SSE stream did not emit event: session_ended upon restore")
	}

	// Old session is dead; k1 still forwards and k2 is gone!
	if respCheck, _ := doDashJSON(t, client, dashBase, "GET", "/ui/api/system/status", ""); respCheck.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old cookie after restore = %d, want 401", respCheck.StatusCode)
	}
	callProxy := func(secret string) int {
		req, _ := http.NewRequest("GET", sv.proxy+"/v1/models", nil)
		req.Header.Set("Authorization", "Bearer "+secret)
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	if code := callProxy(string(k1.Secret)); code != http.StatusOK {
		t.Fatalf("k1 after restore = %d, want 200", code)
	}
	if code := callProxy(string(k2.Secret)); code != http.StatusUnauthorized {
		t.Fatalf("k2 after restore = %d, want 401", code)
	}

	// Re-login, step up, and run online file-based rekey.
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/login", `{"password":"serve-maint-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("re-login = %d %s", resp.StatusCode, body)
	}
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/step-up", `{"password":"serve-maint-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("step-up after restore = %d %s", resp.StatusCode, body)
	}
	origKeyBytes, _ := os.ReadFile(sv.home.keyFile())
	respRekey, bodyRekey := doDashJSON(t, client, dashBase, "POST", "/ui/api/system/rekey", "{}")
	if respRekey.StatusCode != http.StatusOK {
		t.Fatalf("rekey = %d %s", respRekey.StatusCode, bodyRekey)
	}
	newKeyBytes, _ := os.ReadFile(sv.home.keyFile())
	if bytes.Equal(origKeyBytes, newKeyBytes) {
		t.Fatal("master key file did not rotate on online rekey")
	}
	// Proxy keeps serving k1 with zero downtime after rekey!
	if code := callProxy(string(k1.Secret)); code != http.StatusOK {
		t.Fatalf("k1 after online rekey = %d, want 200", code)
	}
	// Confirm database unlocks cleanly after serve stops using the new master key file.
	sv.stop()
	st, v := sv.home.unlock(t, vault.FileSource(sv.home.keyFile()))
	_ = st.Do(t.Context(), func(tx *store.Tx) error {
		cs, err := tx.Credentials()
		if err != nil || len(cs) != 2 {
			t.Fatalf("credentials after rekey = %d, %v", len(cs), err)
		}
		return nil
	})
	v.Close()
	st.Close()
	_ = filepath.Clean(sv.home.keyFile())
}

func TestServeSystemEnvKeySourceRefusesOnlineRekeyWithGuidance(t *testing.T) {
	mk := vault.NewMasterKey()
	defer clear(mk)
	enc := strings.TrimSpace(string(vault.EncodeMasterKey(mk)))
	t.Setenv(vault.EnvVar, enc)
	envMap := map[string]string{vault.EnvVar: enc}
	s, _, _ := testSys(t, envMap)
	h := newRekeyHome(t, vault.EnvSource(io.Discard), []string{"--key-source", "env"})
	cfgPath := filepath.Join(h.config, configFile)
	raw, _ := os.ReadFile(cfgPath)
	yaml := strings.NewReplacer("proxy_listen: 127.0.0.1:8080", "proxy_listen: 127.0.0.1:0", "admin_listen: 127.0.0.1:8081", "admin_listen: 127.0.0.1:0").Replace(string(raw))
	_ = os.WriteFile(cfgPath, []byte(yaml), 0o600)

	var setupToken string
	h.withService(t, vault.EnvSource(io.Discard), func(ctx context.Context, svc *admin.Service) {
		tok, err := svc.CreateSetupToken(ctx, admin.SetupPurposeSetup)
		if err != nil {
			t.Fatal(err)
		}
		setupToken = tok.Token
	})

	var logs syncBuffer
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, s, slog.New(slog.NewTextHandler(&logs, nil)), h.config, vault.Options{AllowDebug: true})
	}()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("serve: %v\n%s", err, logs.String())
		}
	})
	adminRe := regexp.MustCompile(`msg="admin listening" addr=(\S+)`)
	var adminAddr string
	for range 200 {
		if m := adminRe.FindStringSubmatch(logs.String()); m != nil {
			adminAddr = "http://" + m[1]
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if adminAddr == "" {
		t.Fatalf("serve never listened:\n%s", logs.String())
	}

	client, dashBase, _, _ := newDashClient(t, adminAddr)
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupToken, `{"password":"serve-env-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("setup = %d %s", resp.StatusCode, body)
	}
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/step-up", `{"password":"serve-env-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("step-up = %d %s", resp.StatusCode, body)
	}
	_, bodySt := doDashJSON(t, client, dashBase, "GET", "/ui/api/system/status", "")
	var st admin.SystemStatus
	_ = json.Unmarshal(bodySt, &st)
	if st.KeySource != "env" || st.CanRekeyOnline || !strings.Contains(st.RekeyGuidance, vault.EnvVar) {
		t.Fatalf("env status = %+v", st)
	}
	respRekey, bodyRekey := doDashJSON(t, client, dashBase, "POST", "/ui/api/system/rekey", "{}")
	if respRekey.StatusCode != http.StatusConflict || !strings.Contains(string(bodyRekey), vault.EnvVar) {
		t.Fatalf("env rekey = %d %s, want 409 mentioning %s", respRekey.StatusCode, bodyRekey, vault.EnvVar)
	}
}

func TestRegression_F8_RekeyLeavesNothingOfTheOldDataKey(t *testing.T) {
	var setupToken string
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "", func(h rekeyHome) {
		h.withService(t, vault.FileSource(h.keyFile()), func(ctx context.Context, svc *admin.Service) {
			tok, err := svc.CreateSetupToken(ctx, admin.SetupPurposeSetup)
			if err != nil {
				t.Fatal(err)
			}
			setupToken = tok.Token
		})
	})

	readSealed := func() (store.DataKey, store.Credential) {
		t.Helper()
		st, err := store.Open(t.Context(), store.Options{Dir: sv.home.data, Now: s.now()})
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		dk := sv.home.dataKey(t, st)
		var c store.Credential
		if err := st.Do(t.Context(), func(tx *store.Tx) error {
			c, err = tx.CredentialByName("main")
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return dk, c
	}

	oldKey, oldCred := readSealed()

	client, dashBase, _, _ := newDashClient(t, sv.admin)
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupToken, `{"password":"f8-rekey-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("setup = %d %s", resp.StatusCode, body)
	}
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/step-up", `{"password":"f8-rekey-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("step-up = %d %s", resp.StatusCode, body)
	}
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/system/rekey", "{}"); resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /ui/api/system/rekey = %d %s", resp.StatusCode, body)
	}
	sv.stop()

	newKey, newCred := readSealed()
	if newKey.ID == oldKey.ID {
		t.Errorf("the data key is still %s: rekey must replace it, not only wrap it again", oldKey.ID)
	}
	if newCred.DataKeyID != newKey.ID {
		t.Errorf("the credential names data key %s, want %s", newCred.DataKeyID, newKey.ID)
	}
	if bytes.Equal(newCred.Ciphertext, oldCred.Ciphertext) {
		t.Error("the credential's ciphertext did not change")
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(sv.home.db())+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var rows, stale int
	if err := db.QueryRow(`SELECT count(*) FROM data_keys`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM credentials WHERE dek_id <> ?`, newKey.ID).Scan(&stale); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if rows != 1 || stale != 0 {
		t.Errorf("data_keys has %d rows, want 1; %d credentials, deleted ones included, name another data key", rows, stale)
	}
	var dirBytes bytes.Buffer
	err = filepath.WalkDir(sv.home.data, func(path string, d os.DirEntry, werr error) error {
		if werr != nil || d.IsDir() {
			return werr
		}
		b, rerr := os.ReadFile(path)
		if rerr != nil {
			return rerr
		}
		dirBytes.Write(b)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for what, b := range map[string][]byte{"wrapped data key": oldKey.Wrapped, "ciphertext": oldCred.Ciphertext} {
		if bytes.Contains(dirBytes.Bytes(), b) {
			t.Errorf("the old %s is still in the data directory", what)
		}
	}
}
