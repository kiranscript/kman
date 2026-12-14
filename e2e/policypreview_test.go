package e2e_test

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// A warning before a cap must name exactly what the proxy then refuses.
func TestKeyUpdateWarnsOfExactlyWhatTheProxyThenRefuses(t *testing.T) {
	t.Parallel()
	// The upstream answers under a dated name, as providers do.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"model":"my-model-2026-01-01","usage":{"prompt_tokens":1,"completion_tokens":1}}`)
	}))
	t.Cleanup(upstream.Close)
	host, port, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	number, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	h, s, api := serveWithAdmin(t)
	api.mustAddPlainUpstream(t, "mock", host, number, admin.UpstreamSettings{Profile: ptr("openai")})
	created := api.mustCreateKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "mock"})
	p := &proxied{t: t, h: h, s: s, api: api, keyID: created.Key.ID, secret: string(created.Secret)}
	p.setPrices("my-model")

	models := func() (*http.Response, string) { return p.send("GET", "/v1/models", nil) }
	chat := func(model string) (*http.Response, string) {
		return p.send("POST", "/v1/chat/completions", strings.NewReader(`{"model":"`+model+`","messages":[]}`))
	}
	for _, send := range []func() (*http.Response, string){models, func() (*http.Response, string) { return chat("my-model") },
		func() (*http.Response, string) { return chat("my-finetune-xyz") }} {
		if resp, body := send(); resp.StatusCode != 200 {
			t.Fatalf("uncapped: %d %s", resp.StatusCode, body)
		}
	}
	// Events reach the store a moment after the response.
	deadline := time.Now().Add(15 * time.Second)
	for {
		page := api.mustListEvents(t, admin.EventQuery{Key: p.keyID, Limit: 10})
		if len(page.Events) >= 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the three requests are not in the events: %+v", page.Events)
		}
		time.Sleep(100 * time.Millisecond)
	}

	draftPolicy := json.RawMessage(`{"daily_cap_micro":5000000}`)
	preview, err := api.PreviewKeyPolicy(t.Context(), admin.PolicyPreviewRequest{ID: p.keyID, Policy: draftPolicy})
	if err != nil {
		t.Fatalf("PreviewKeyPolicy: %v", err)
	}
	wantRefused := []admin.RefusedRequests{
		{Code: admin.RefusedPrice, Model: "my-finetune-xyz", Requests: 1},
		{Code: admin.RefusedUnmetered, Operation: "GET /v1/models", Requests: 1},
	}
	if preview.KeyID != p.keyID || preview.Requests != 2 || !slices.Equal(preview.Refused, wantRefused) {
		t.Fatalf("PreviewKeyPolicy = %+v, want requests=2 refused=%+v", preview, wantRefused)
	}

	api.mustUpdateKey(t, admin.KeyUpdate{ID: p.keyID, Policy: draftPolicy})
	resp, body := models()
	wantError(t, resp, body, http.StatusForbidden, "unmetered_request")
	resp, body = chat("my-finetune-xyz")
	wantError(t, resp, body, http.StatusForbidden, "unknown_model_price")
	if resp, body := chat("my-model"); resp.StatusCode != 200 {
		t.Errorf("the priced model, which no warning named: %d %s", resp.StatusCode, body)
	}
}
