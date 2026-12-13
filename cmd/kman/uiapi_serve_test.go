package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/vault"
)

func TestServeUIAPIWiringAuthStepUpStreamAndIsolation(t *testing.T) {
	const deadline = 400 * time.Millisecond
	was := adminReadTimeout
	adminReadTimeout = deadline
	t.Cleanup(func() { adminReadTimeout = was })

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
	u, err := url.Parse(sv.admin)
	if err != nil {
		t.Fatal(err)
	}
	port := u.Port()
	dashBase := "http://kman.localhost:" + port
	dialAddr := u.Host

	jar, _ := cookiejar.New(nil)
	client := &http.Client{
		Timeout: 5 * time.Second,
		Jar:     jar,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, dialAddr)
			},
		},
	}

	doJSON := func(method, target, body string) (*http.Response, []byte) {
		t.Helper()
		var rd io.Reader
		if body != "" {
			rd = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, target, rd)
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

	// 1. Wrong host (127.0.0.1) on /ui/api/* is rejected with 421.
	respBad, _ := doJSON("GET", sv.admin+"/ui/api/auth/status", "")
	if respBad.StatusCode != http.StatusMisdirectedRequest {
		t.Fatalf("GET /ui/api/auth/status on 127.0.0.1 = %d, want 421", respBad.StatusCode)
	}

	// 2. Auth status before setup.
	respSt, bodySt := doJSON("GET", dashBase+"/ui/api/auth/status", "")
	if respSt.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/auth/status = %d %s", respSt.StatusCode, bodySt)
	}
	var st struct {
		NeedsSetup    bool `json:"needs_setup"`
		Authenticated bool `json:"authenticated"`
	}
	_ = json.Unmarshal(bodySt, &st)
	if !st.NeedsSetup || st.Authenticated {
		t.Fatalf("status = %+v, want needs_setup=true", st)
	}

	// 3. Complete setup via /ui/api/auth/setup/{token}.
	respSetup, bodySetup := doJSON("POST", dashBase+"/ui/api/auth/setup/"+setupToken, `{"password":"serve-operator-password"}`)
	if respSetup.StatusCode != http.StatusOK || respSetup.Header.Get("Clear-Site-Data") != `"cache", "storage"` {
		t.Fatalf("setup = %d Clear-Site-Data=%q %s", respSetup.StatusCode, respSetup.Header.Get("Clear-Site-Data"), bodySetup)
	}

	// 4. /ui/api/v1/* works with cookie jar; /admin/v1/* rejects the cookie.
	respUps, bodyUps := doJSON("GET", dashBase+"/ui/api/v1/upstreams", "")
	if respUps.StatusCode != http.StatusOK || !strings.Contains(string(bodyUps), `"openai"`) {
		t.Fatalf("GET /ui/api/v1/upstreams = %d %s", respUps.StatusCode, bodyUps)
	}
	reqAdmCookie, _ := http.NewRequest("GET", dashBase+"/admin/v1/upstreams", nil)
	for _, c := range jar.Cookies(respUps.Request.URL) {
		reqAdmCookie.AddCookie(c)
	}
	respAdmCookie, err := client.Do(reqAdmCookie)
	if err != nil {
		t.Fatal(err)
	}
	respAdmCookie.Body.Close()
	if respAdmCookie.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/admin/v1/upstreams with browser cookie = %d, want 401", respAdmCookie.StatusCode)
	}

	// 5. Step-up protected /ui/api/v1/* routes require step-up first, then succeed after /ui/api/auth/step-up.
	respNoSU, bodyNoSU := doJSON("POST", dashBase+"/ui/api/v1/admin-tokens", `{"name":"ci-from-ui"}`)
	if respNoSU.StatusCode != http.StatusForbidden || !strings.Contains(string(bodyNoSU), `"step_up_required"`) {
		t.Fatalf("createAdminToken without step-up = %d %s, want 403 step_up_required", respNoSU.StatusCode, bodyNoSU)
	}
	respSU, bodySU := doJSON("POST", dashBase+"/ui/api/auth/step-up", `{"password":"serve-operator-password"}`)
	if respSU.StatusCode != http.StatusOK {
		t.Fatalf("step-up = %d %s", respSU.StatusCode, bodySU)
	}
	respTok, bodyTok := doJSON("POST", dashBase+"/ui/api/v1/admin-tokens", `{"name":"ci-from-ui"}`)
	if respTok.StatusCode != http.StatusCreated {
		t.Fatalf("createAdminToken after step-up = %d %s", respTok.StatusCode, bodyTok)
	}
	respBk, bodyBk := doJSON("POST", dashBase+"/ui/api/v1/backup", "")
	if respBk.StatusCode != http.StatusOK || respBk.Header.Get("Content-Type") != "application/octet-stream" || len(bodyBk) == 0 {
		t.Fatalf("backup = %d ct=%q len=%d", respBk.StatusCode, respBk.Header.Get("Content-Type"), len(bodyBk))
	}

	// 6. /ui/api/stream outlasts adminReadTimeout and receives event: invalidate on mutation.
	var cookieHeader strings.Builder
	for i, c := range jar.Cookies(respUps.Request.URL) {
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
			t.Fatalf("stream did not open: %v", err)
		}
	}
	_ = conn.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	_, _ = io.Copy(io.Discard, br)

	// Outlast 4 * adminReadTimeout without read timeout closing the connection.
	_ = conn.SetReadDeadline(time.Now().Add(4 * deadline))
	if _, err := br.ReadByte(); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("stream ended after read deadline: %v", err)
	}

	// Trigger a mutation and verify event: invalidate arrives over the open TCP stream.
	respKey, bodyKey := doJSON("POST", dashBase+"/ui/api/v1/keys", `{"name":"app","upstream":"openai"}`)
	if respKey.StatusCode != http.StatusCreated {
		t.Fatalf("createKey = %d %s", respKey.StatusCode, bodyKey)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var gotInvalidate bool
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			break
		}
		if strings.Contains(line, "event: invalidate") {
			gotInvalidate = true
			break
		}
	}
	if !gotInvalidate {
		t.Fatal("did not receive event: invalidate over /ui/api/stream")
	}
}
