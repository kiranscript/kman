package e2e_test

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// A warning before a cap must name exactly what the proxy then refuses.
func TestKeyUpdateWarnsOfExactlyWhatTheProxyThenRefuses(t *testing.T) {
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
	h := installed(t)
	s := h.serve(t)
	h.login(t, s)
	h.addUpstream(t, "mock", host, number, "--profile", "openai")
	p := &proxied{t: t, h: h, s: s, secret: h.createKey(t, "my-app", "mock")}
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
		out, _ := h.mustRun(t, "events", "--limit", "10")
		if strings.Count(out, "/v1/") >= 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the three requests are not in the events:\n%s", out)
		}
		time.Sleep(100 * time.Millisecond)
	}

	_, warned := h.mustRun(t, "key", "update", "my-app", "--policy", `{"daily_cap_micro":5000000}`)
	for _, want := range []string{"this key made 2 requests", "1 × GET /v1/models: unmetered_request", "1 × model my-finetune-xyz: unknown_model_price"} {
		if !strings.Contains(warned, want) {
			t.Errorf("no %q in:\n%s", want, warned)
		}
	}
	resp, body := models()
	wantError(t, resp, body, http.StatusForbidden, "unmetered_request")
	resp, body = chat("my-finetune-xyz")
	wantError(t, resp, body, http.StatusForbidden, "unknown_model_price")
	if resp, body := chat("my-model"); resp.StatusCode != 200 {
		t.Errorf("the priced model, which no warning named: %d %s", resp.StatusCode, body)
	}
}
