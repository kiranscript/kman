package e2e_test

import (
	"encoding/json"
	"errors"
	"net"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func TestAnAdminTokenIsCreatedUsedRevokedAndAudited(t *testing.T) {
	t.Parallel()
	_, _, api := serveWithAdmin(t)

	created, err := api.CreateAdminToken(t.Context(), admin.CreateAdminTokenRequest{Name: "ci"})
	if err != nil || !adminToken.MatchString(created.Secret) {
		t.Fatalf("CreateAdminToken = %+v, %v", created, err)
	}
	ci := api.withToken(created.Secret)
	ci.mustUpdateSettings(t, admin.SettingsUpdate{SpendTimezone: ptr("Europe/Berlin")})
	if got, err := ci.Settings(t.Context()); err != nil || got.SpendTimezone != "Europe/Berlin" {
		t.Errorf("Settings().SpendTimezone = %q, %v", got.SpendTimezone, err)
	}

	if _, err := api.RevokeAdminToken(t.Context(), admin.AdminTokenName{Name: "ci"}); err != nil {
		t.Fatalf("RevokeAdminToken: %v", err)
	}
	_, err = ci.ListAdminTokens(t.Context())
	var ae *admin.Error
	if !errors.As(err, &ae) || ae.Code != admin.CodeUnauthorized {
		t.Errorf("the revoked token: err = %v, want *admin.Error(%q)", err, admin.CodeUnauthorized)
	}

	page := api.mustListAudit(t, admin.AuditQuery{})
	var got []string
	for _, e := range page.Entries {
		target := e.TargetKind + "/" + e.TargetID
		if e.Action == "dashboard.setup_token" && strings.HasPrefix(e.TargetID, "st_") {
			target = "setup_token/st_*"
		}
		if strings.HasPrefix(e.TargetID, "ds_") {
			target = e.TargetKind + "/ds_*"
		}
		got = append(got, e.Actor+" "+e.Action+" "+target)
	}
	want := []string{
		"system:setup dashboard.setup_token setup_token/st_*",
		"system:setup dashboard.setup_token setup_token/st_*",
		"operator dashboard.setup_complete operator/operator",
		"operator dashboard.step_up dashboard_session/ds_*",
		"operator admin_token.create admin_token/owner",
		"operator dashboard.logout dashboard_session/ds_*",
		"owner admin_token.create admin_token/ci",
		"ci settings.set setting/spend_timezone",
		"owner admin_token.revoke admin_token/ci",
	}
	if !slices.Equal(got, want) {
		t.Errorf("audit log:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if n := len(page.Entries); n > 1 && page.Entries[n-1].ClientIP != "127.0.0.1" {
		t.Errorf("the revoke was recorded from %q, want 127.0.0.1", page.Entries[n-1].ClientIP)
	}
	rawAudit, err := json.Marshal(page)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawAudit), created.Secret) {
		t.Error("the audit log shows a secret")
	}
}

func TestTheAdminAPIServesItsOpenAPIDocument(t *testing.T) {
	t.Parallel()
	h := installed(t)
	s := h.serve(t)
	if code := get(t, s.admin, "/admin/v1/openapi.json"); code != 200 {
		t.Errorf("GET /admin/v1/openapi.json = %d, want 200", code)
	}
	if code := get(t, s.admin, "/admin/v1/whoami"); code != 401 {
		t.Errorf("GET /admin/v1/whoami with no token = %d, want 401", code)
	}
}

func TestPriceListShowsTheEmbeddedTableAndItsAge(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)

	gpt54, err := api.ListPrices(t.Context(), admin.PriceQuery{Model: "gpt-5.4"})
	if err != nil {
		t.Fatalf("ListPrices(gpt-5.4): %v", err)
	}
	if gpt54.Status.GeneratedAt.IsZero() || gpt54.Status.AgeDays < 0 {
		t.Errorf("no price status age: %+v", gpt54.Status)
	}
	if !slices.ContainsFunc(gpt54.Models, func(m admin.PriceModel) bool {
		return m.Preset == "" && m.Model == "gpt-5.4" && m.InputMicro == 2_500_000 && m.OutputMicro == 15_000_000 &&
			m.CachedMicro != nil && *m.CachedMicro == 250_000 && m.MaxOutput == 128000
	}) {
		t.Errorf("no gpt-5.4 row: %+v", gpt54.Models)
	}

	ds, err := api.ListPrices(t.Context(), admin.PriceQuery{Preset: "deepseek", Model: "deepseek-v4-pro"})
	if err != nil {
		t.Fatalf("ListPrices(deepseek-v4-pro): %v", err)
	}
	if !slices.ContainsFunc(ds.Models, func(m admin.PriceModel) bool {
		return m.Preset == "deepseek" && m.Model == "deepseek-v4-pro" && m.InputMicro == 1_320_000 && m.OutputMicro == 3_960_000
	}) {
		t.Errorf("DeepSeek is not at its peak price: %+v", ds.Models)
	}

	out, _ := h.with("KMAN_ADMIN_URL=http://" + s.admin).mustRun(t)
	if !strings.Contains(out, "kman.localhost") || !strings.Contains(out, "/ui/") {
		t.Errorf("plain kman printed:\n%s", out)
	}
}

// TestPriceCommandsMakeNoOutboundCall runs serve and the price Admin API with
// every proxy variable pointing at a listener that records what reaches it. A
// fetch through any standard client would arrive here, and the gate
// TestPricingCannotReachTheNetwork covers a dial of its own.
func TestPriceCommandsMakeNoOutboundCall(t *testing.T) {
	t.Parallel()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	var calls atomic.Int32
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			calls.Add(1)
			c.Close()
		}
	}()
	proxy := "http://" + l.Addr().String()
	h := installed(t).with("HTTPS_PROXY="+proxy, "HTTP_PROXY="+proxy, "ALL_PROXY="+proxy, "https_proxy="+proxy, "http_proxy="+proxy)
	s := h.serve(t)
	api := h.adminClient(t, s)
	if _, err := api.ListPrices(t.Context(), admin.PriceQuery{}); err != nil {
		t.Fatalf("ListPrices: %v", err)
	}
	if _, err := api.PriceDataStatus(t.Context()); err != nil {
		t.Fatalf("PriceDataStatus: %v", err)
	}
	h.with("KMAN_ADMIN_URL=http://" + s.admin).mustRun(t)
	if n := calls.Load(); n != 0 {
		t.Errorf("%d connections reached the proxy", n)
	}
}
