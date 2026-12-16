package dashboard_test

import (
	"net/http"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// Security review of v0.3.0, L-2 (preserved for React SPA & /ui/api/auth/*):
// a refused request to any sign-in/setup/logout route MUST NOT send
// Clear-Site-Data; only requests that pass origin/CSRF checks do.
func TestARefusedRequestToAnAuthEndpointClearsNothing(t *testing.T) {
	in := newUIInstall(t, testOrigin, false)
	tok, err := in.svc.CreateSetupToken(admin.WithCaller(t.Context(), admin.Caller{Actor: "system:init"}), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{
		testOrigin + "/ui/login",
		testOrigin + "/ui/setup/" + tok.Token,
	} {
		for name, headers := range map[string]map[string]string{
			"cross-site image": {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors"},
			"same-site frame":  {"Sec-Fetch-Site": "same-site", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate"},
		} {
			w := in.req("GET", target, "", headers)
			if w.Code != http.StatusForbidden {
				t.Errorf("%s %s: got %d, want 403", name, target, w.Code)
			}
			if got := w.Header().Get("Clear-Site-Data"); got != "" {
				t.Errorf("%s %s: refused request leaked Clear-Site-Data %q", name, target, got)
			}
		}
		wOK := in.req("GET", target, "", map[string]string{"Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"})
		if wOK.Header().Get("Clear-Site-Data") != `"cache", "storage"` {
			t.Errorf("GET %s: Clear-Site-Data = %q", target, wOK.Header().Get("Clear-Site-Data"))
		}
	}

	for _, tc := range []struct {
		path string
		body string
	}{
		{"/ui/api/auth/setup/" + tok.Token, `{"password":"correct-horse-battery"}`},
		{"/ui/api/auth/login", `{"password":"correct-horse-battery"}`},
		{"/ui/api/auth/logout", ""},
		{"/ui/api/auth/sessions/revoke-all", ""},
	} {
		for name, headers := range map[string]map[string]string{
			"cross-site":          {"Sec-Fetch-Site": "cross-site"},
			"same-site":           {"Sec-Fetch-Site": "same-site"},
			"foreign origin post": {"Origin": "http://kman.localhost:8082"},
		} {
			w := in.req("POST", testOrigin+tc.path, tc.body, headers)
			if w.Code != http.StatusForbidden {
				t.Errorf("%s POST %s: got %d, want 403", name, tc.path, w.Code)
			}
			if got := w.Header().Get("Clear-Site-Data"); got != "" {
				t.Errorf("%s POST %s: refused request leaked Clear-Site-Data %q", name, tc.path, got)
			}
		}
	}

	// Same-origin auth failures (invalid token, bad JSON, wrong password) MUST NOT
	// emit Clear-Site-Data either (v0.4.0 security review L-1).
	sameOrigin := map[string]string{
		"Origin":         testOrigin,
		"Sec-Fetch-Site": "same-origin",
		"Content-Type":   "application/json",
	}
	wBadSetup := in.req("POST", testOrigin+"/ui/api/auth/setup/not-a-valid-token", `{"password":"correct-horse-battery"}`, sameOrigin)
	if wBadSetup.Code != http.StatusUnauthorized {
		t.Fatalf("bad setup POST = %d, want 401", wBadSetup.Code)
	}
	if got := wBadSetup.Header().Get("Clear-Site-Data"); got != "" {
		t.Errorf("failed same-origin setup leaked Clear-Site-Data %q", got)
	}
	wOKSetup := in.req("POST", testOrigin+"/ui/api/auth/setup/"+tok.Token, `{"password":"correct-horse-battery"}`, sameOrigin)
	if wOKSetup.Code != http.StatusOK {
		t.Fatalf("valid setup POST = %d, want 200", wOKSetup.Code)
	}
	if got := wOKSetup.Header().Get("Clear-Site-Data"); got != `"cache", "storage"` {
		t.Errorf("valid setup POST: Clear-Site-Data = %q", got)
	}
	wBadLogin := in.req("POST", testOrigin+"/ui/api/auth/login", `{"password":"wrong-password-12345"}`, sameOrigin)
	if wBadLogin.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password login POST = %d, want 401", wBadLogin.Code)
	}
	if got := wBadLogin.Header().Get("Clear-Site-Data"); got != "" {
		t.Errorf("failed same-origin login leaked Clear-Site-Data %q", got)
	}
}
