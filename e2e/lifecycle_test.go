package e2e_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// thing is the request every lifecycle test makes of kman.
func (p *proxied) thing() (status int, errCode string, body string) {
	p.t.Helper()
	resp, body := p.send("POST", "/v1/things", strings.NewReader("{}"))
	return resp.StatusCode, resp.Header.Get("X-Kman-Error"), body
}

// Each of these is the very next request after the Admin API call returns: nothing
// waits, and the server is not restarted.
func TestDisablingAndRevokingAKeyStopTheNextRequest(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json-twice")
	api := p.admin()
	id := p.id()
	if status, _, _ := p.thing(); status != 201 {
		t.Fatalf("a good key: %d", status)
	}

	api.mustDisableKey(t, admin.ContainKeyRequest{ID: id})
	resp, body := p.send("POST", "/v1/things", strings.NewReader("{}"))
	wantError(t, resp, body, 403, "key_disabled")

	api.mustEnableKey(t, id)
	if status, code, body := p.thing(); status != 201 || code != "" {
		t.Errorf("after enable: %d %q %s", status, code, body)
	}

	api.mustRevokeKey(t, admin.ContainKeyRequest{ID: id})
	resp, body = p.send("POST", "/v1/things", strings.NewReader("{}"))
	wantError(t, resp, body, 401, "key_revoked")

	// A revoked key stays revoked.
	_, err := api.EnableKey(t.Context(), admin.KeyRef{ID: id})
	var ae *admin.Error
	if !errors.As(err, &ae) || ae.Code != admin.CodeConflict || !strings.Contains(ae.Message, "revoked") {
		t.Errorf("enabling a revoked key: err = %v, want conflict revoked", err)
	}
	resp, body = p.send("POST", "/v1/things", strings.NewReader("{}"))
	wantError(t, resp, body, 401, "key_revoked")

	if got := len(p.mock.requests()); got != 2 {
		t.Errorf("the upstream got %d requests, want the 2 made with a working key", got)
	}
}

func TestAnExpiredKeyStopsTheNextRequest(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json")
	api := p.admin()
	id := p.id()
	api.mustUpdateKey(t, admin.KeyUpdate{ID: id, TTLSeconds: ptr(int64(3))})
	if status, _, _ := p.thing(); status != 201 {
		t.Fatalf("before its expiry: %d", status)
	}
	expires := api.mustGetKey(t, id).ExpiresAt
	time.Sleep(time.Until(expires) + 200*time.Millisecond)

	resp, body := p.send("POST", "/v1/things", strings.NewReader("{}"))
	wantError(t, resp, body, 401, "key_expired")
	if got := len(p.mock.requests()); got != 1 {
		t.Errorf("the upstream got %d requests, want 1", got)
	}
}

func TestNoKeyMayBeCreatedOrExtendedPastTheMaximumLifetime(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "")
	api := p.admin()
	id := p.id()
	_, err := api.CreateKey(t.Context(), admin.CreateKeyRequest{Name: "long", Upstream: "mock", TTLSeconds: ptr(int64(400 * 86400))})
	var ae *admin.Error
	if !errors.As(err, &ae) || ae.Code != admin.CodeInvalid || !strings.Contains(ae.Message, "maximum key lifetime") {
		t.Errorf("create past the maximum: err = %v, want invalid maximum key lifetime", err)
	}
	_, err = api.UpdateKey(t.Context(), admin.KeyUpdate{ID: id, TTLSeconds: ptr(int64(400 * 86400))})
	if !errors.As(err, &ae) || ae.Code != admin.CodeInvalid || !strings.Contains(ae.Message, "maximum key lifetime") {
		t.Errorf("extend past the maximum: err = %v, want invalid maximum key lifetime", err)
	}
	_, err = api.CreateKey(t.Context(), admin.CreateKeyRequest{Name: "forever", Upstream: "mock", TTLSeconds: ptr(int64(0))})
	if !errors.As(err, &ae) || ae.Code != admin.CodeInvalid || !strings.Contains(ae.Message, "every key expires") {
		t.Errorf("never: err = %v, want invalid every key expires", err)
	}
	api.mustUpdateKey(t, admin.KeyUpdate{ID: id, TTLSeconds: ptr(int64(364 * 86400))})
}
