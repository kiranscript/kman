package main

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/vault"
)

func TestResetPasswordHelpAndValidation(t *testing.T) {
	s, _, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"reset-password", "--help"}, s); code != 0 {
		t.Fatalf("reset-password --help exited %d, want 0:\n%s", code, stderr)
	}
	if !strings.Contains(stderr.String(), "usage: kman reset-password") {
		t.Fatalf("unexpected help output:\n%s", stderr)
	}

	// Missing config dir fails cleanly.
	s, _, stderr = testSys(t, nil)
	if code := run(t.Context(), []string{"reset-password", "--config-dir", t.TempDir(), "--allow-debug"}, s); code != 1 {
		t.Fatalf("reset-password without config exited %d, want 1:\n%s", code, stderr)
	}

	// Wrong master key is refused before minting any token.
	h := newRekeyHome(t, nil, nil)
	wrongMK := vault.EncodeMasterKey(vault.NewMasterKey())
	if err := os.WriteFile(h.keyFile(), wrongMK, fileMode); err != nil {
		t.Fatal(err)
	}
	s, _, stderr = testSys(t, nil)
	if code := run(t.Context(), []string{"reset-password", "--config-dir", h.config, "--allow-debug"}, s); code != 1 || !strings.Contains(stderr.String(), "unwrap") {
		t.Fatalf("reset-password with wrong master key exited %d:\n%s", code, stderr)
	}

	// Disabled dashboard is refused.
	h2 := newRekeyHome(t, nil, nil)
	cfgPath := filepath.Join(h2.config, configFile)
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, append(raw, []byte("\ndashboard: false\n")...), fileMode); err != nil {
		t.Fatal(err)
	}
	s, _, stderr = testSys(t, nil)
	if code := run(t.Context(), []string{"reset-password", "--config-dir", h2.config, "--allow-debug"}, s); code != 1 || !strings.Contains(stderr.String(), "dashboard") {
		t.Fatalf("reset-password with disabled dashboard exited %d:\n%s", code, stderr)
	}
}

func TestResetPasswordStoppedAndConcurrentWithServe(t *testing.T) {
	// 1. Offline: reset-password mints a valid reset URL on custom dashboard.url.
	h := newRekeyHome(t, nil, nil)
	cfgPath := filepath.Join(h.config, configFile)
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, append(raw, []byte("\ndashboard:\n  url: https://dash.example\n")...), fileMode); err != nil {
		t.Fatal(err)
	}
	s, stdout, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"reset-password", "--config-dir", h.config, "--allow-debug"}, s); code != 0 {
		t.Fatalf("reset-password offline exited %d:\n%s%s", code, stdout, stderr)
	}
	if !strings.Contains(stdout.String(), "https://dash.example/ui/setup/") {
		t.Fatalf("offline reset-password stdout = %q, want https://dash.example/ui/setup/...", stdout.String())
	}

	// 2. Concurrent with running serve (WAL mode): mints reset link, resets password, revokes prior session.
	var setupToken string
	s2, _, _ := testSys(t, nil)
	sv := serveHome(t, s2, "", func(rh rekeyHome) {
		rh.withService(t, vault.FileSource(rh.keyFile()), func(ctx context.Context, svc *admin.Service) {
			tok, err := svc.CreateSetupToken(ctx, admin.SetupPurposeSetup)
			if err != nil {
				t.Fatal(err)
			}
			setupToken = tok.Token
		})
	})

	client, dashBase, _, _ := newDashClient(t, sv.admin)
	if resp, body := doDashJSON(t, client, dashBase, "POST", "/ui/api/auth/setup/"+setupToken, `{"password":"initial-operator-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("initial setup = %d %s", resp.StatusCode, body)
	}

	sReset, outReset, errReset := testSys(t, map[string]string{"KMAN_ADMIN_URL": sv.admin})
	if code := run(t.Context(), []string{"reset-password", "--config-dir", sv.home.config, "--allow-debug"}, sReset); code != 0 {
		t.Fatalf("reset-password while serving exited %d:\n%s%s", code, outReset, errReset)
	}
	re := regexp.MustCompile(`http://kman\.localhost:\d+/ui/setup/(\S+)`)
	m := re.FindStringSubmatch(outReset.String())
	if m == nil {
		t.Fatalf("reset-password output lacks setup URL:\n%s", outReset.String())
	}
	resetTok := m[1]

	// Existing sessions are revoked immediately when reset-password runs, before
	// the reset link is even redeemed (v0.4.0 security review M-2).
	if resp, _ := doDashJSON(t, client, dashBase, "GET", "/ui/api/v1/upstreams", ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("prior session immediately after reset-password = %d, want 401", resp.StatusCode)
	}

	// Complete reset on the live server using a fresh browser client.
	client2, _, _, _ := newDashClient(t, sv.admin)
	if resp, body := doDashJSON(t, client2, dashBase, "POST", "/ui/api/auth/setup/"+resetTok, `{"password":"reset-operator-password"}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("reset setup POST = %d %s", resp.StatusCode, body)
	}

	// Prior session cookie is revoked; new session works.
	if resp, _ := doDashJSON(t, client, dashBase, "GET", "/ui/api/v1/upstreams", ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("prior session after reset = %d, want 401", resp.StatusCode)
	}
	if resp, body := doDashJSON(t, client2, dashBase, "GET", "/ui/api/v1/upstreams", ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("new session after reset = %d %s", resp.StatusCode, body)
	}
}
