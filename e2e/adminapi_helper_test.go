package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const adminAPIPrefix = "/admin/v1"

// adminClient is a typed HTTP client for kman's /admin/v1 API using bearer-token auth.
type adminClient struct {
	base  string // e.g. http://127.0.0.1:PORT or http://kman for Unix sockets
	shown string
	token string
	tr    *http.Transport
	hc    *http.Client
}

var _ admin.API = (*adminClient)(nil)

// newAdminClient builds a bearer-token client targeting addr (http://..., https://...,
// unix:/abs/path, or bare host:port).
func newAdminClient(t *testing.T, addr, token string) *adminClient {
	t.Helper()
	tr := &http.Transport{Proxy: nil, ForceAttemptHTTP2: true, IdleConnTimeout: 30 * time.Second}
	c := &adminClient{
		shown: addr,
		token: token,
		tr:    tr,
		hc:    &http.Client{Transport: tr, Timeout: 30 * time.Second},
	}
	if sock, ok := strings.CutPrefix(addr, "unix:"); ok {
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", sock)
		}
		c.base = "http://kman"
		return c
	}
	target := addr
	if !strings.Contains(target, "://") {
		target = "http://" + target
	}
	u, err := url.Parse(target)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		t.Fatalf("invalid admin address %q: %v", addr, err)
	}
	c.base = u.Scheme + "://" + u.Host
	return c
}

// withToken returns a shallow copy of c authenticating with token.
func (c *adminClient) withToken(token string) *adminClient {
	cp := *c
	cp.token = token
	return &cp
}

// adminClient returns a /admin/v1 client for s using token.
func (s *server) adminClient(t *testing.T, token string) *adminClient {
	t.Helper()
	return newAdminClient(t, s.admin, token)
}

const defaultTestOperatorPassword = "e2e-owner-password-2026"

func uiJSONPost(t *testing.T, client *http.Client, origin, path, body string) (int, []byte) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, origin+path, rd)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", origin)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp.StatusCode, raw
}

func (h *home) mintAdminTokenFromSession(t *testing.T, client *http.Client, origin, password string) string {
	t.Helper()
	if status, raw := uiJSONPost(t, client, origin, "/ui/api/auth/step-up", fmt.Sprintf(`{"password":%q}`, password)); status != http.StatusOK {
		t.Fatalf("POST /ui/api/auth/step-up = %d: %s", status, raw)
	}
	status, raw := uiJSONPost(t, client, origin, "/ui/api/v1/admin-tokens", `{"name":"owner"}`)
	if status != http.StatusCreated {
		t.Fatalf("POST /ui/api/v1/admin-tokens = %d: %s", status, raw)
	}
	var created admin.CreatedAdminToken
	if err := json.Unmarshal(raw, &created); err != nil || created.Secret == "" {
		t.Fatalf("decode created admin token (%s): %v", raw, err)
	}
	h.adminToken = created.Secret
	return created.Secret
}

// ensureAdminToken completes initial browser setup on s if needed and mints an
// owner admin token for /admin/v1 tests, caching it on h across server restarts.
func (h *home) ensureAdminToken(t *testing.T, s *server) string {
	t.Helper()
	if h.adminToken != "" {
		return h.adminToken
	}
	setupURL, tok := waitSetupURL(t, s)
	origin := setupURL.Scheme + "://" + setupURL.Host
	client := uiClientFor(s.admin)
	uiCompleteSetup(t, client, origin, tok, defaultTestOperatorPassword)
	defer uiJSONPost(t, client, origin, "/ui/api/auth/logout", "")
	if status, raw := uiJSONPost(t, client, origin, "/ui/api/auth/step-up", fmt.Sprintf(`{"password":%q}`, defaultTestOperatorPassword)); status != http.StatusOK {
		t.Fatalf("POST /ui/api/auth/step-up = %d: %s", status, raw)
	}
	status, raw := uiJSONPost(t, client, origin, "/ui/api/v1/admin-tokens", `{"name":"owner"}`)
	if status != http.StatusCreated {
		t.Fatalf("POST /ui/api/v1/admin-tokens = %d: %s", status, raw)
	}
	var created admin.CreatedAdminToken
	if err := json.Unmarshal(raw, &created); err != nil || created.Secret == "" {
		t.Fatalf("decode created admin token (%s): %v", raw, err)
	}
	h.adminToken = created.Secret
	return created.Secret
}

// adminClient returns a /admin/v1 client for s authenticated with h's owner token.
func (h *home) adminClient(t *testing.T, s *server) *adminClient {
	t.Helper()
	return s.adminClient(t, h.ensureAdminToken(t, s))
}

// uiDashSession ensures initial setup is complete on s, logs in with password
// (or defaultTestOperatorPassword if empty), performs step-up elevation, and
// returns an authenticated cookie-jar HTTP client and dashboard origin.
func (h *home) uiDashSession(t *testing.T, s *server, password string) (*http.Client, string) {
	t.Helper()
	if password == "" {
		password = defaultTestOperatorPassword
	}
	client := uiClientFor(s.admin)
	_, port, err := net.SplitHostPort(s.admin)
	if err != nil {
		t.Fatalf("split admin addr %q: %v", s.admin, err)
	}
	origin := "http://kman.localhost:" + port

	resp, err := client.Get(origin + "/ui/api/auth/status")
	if err != nil {
		t.Fatalf("GET /ui/api/auth/status: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/auth/status = %d: %s", resp.StatusCode, raw)
	}
	var st struct {
		NeedsSetup bool `json:"needs_setup"`
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("decode auth status (%s): %v", raw, err)
	}
	if st.NeedsSetup {
		setupURL, tok := waitSetupURL(t, s)
		origin = setupURL.Scheme + "://" + setupURL.Host
		uiCompleteSetup(t, client, origin, tok, password)
	} else {
		if code, body := uiJSONPost(t, client, origin, "/ui/api/auth/login", fmt.Sprintf(`{"password":%q}`, password)); code != http.StatusOK {
			t.Fatalf("POST /ui/api/auth/login = %d: %s", code, body)
		}
	}
	if code, body := uiJSONPost(t, client, origin, "/ui/api/auth/step-up", fmt.Sprintf(`{"password":%q}`, password)); code != http.StatusOK {
		t.Fatalf("POST /ui/api/auth/step-up = %d: %s", code, body)
	}
	return client, origin
}

// serveWithAdmin installs a fresh kman home, starts kman serve, and returns an owner adminClient.
func serveWithAdmin(t *testing.T) (*home, *server, *adminClient) {
	t.Helper()
	h := installed(t)
	s := h.serve(t)
	return h, s, h.adminClient(t, s)
}

// ptr returns a pointer to v for optional admin request fields.
func ptr[T any](v T) *T { return &v }

// doRaw sends one /admin/v1 request and returns its HTTP status, headers, and raw body.
func (c *adminClient) doRaw(ctx context.Context, method, path string, query url.Values, body any) (int, http.Header, []byte, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, nil, nil, err
		}
		rd = bytes.NewReader(b)
	}
	u := c.base + adminAPIPrefix + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, u, rd)
	if err != nil {
		return 0, nil, nil, err
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return 0, nil, nil, fmt.Errorf("admin API %s %s (%s): %w", method, path, c.shown, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return resp.StatusCode, resp.Header, nil, fmt.Errorf("read response %s %s (%s): %w", method, path, c.shown, err)
	}
	return resp.StatusCode, resp.Header, raw, nil
}

// do sends one /admin/v1 request and decodes the JSON response into out,
// returning *admin.Error when the server answers with a non-2xx error payload.
func (c *adminClient) do(ctx context.Context, method, path string, query url.Values, body, out any) error {
	status, _, raw, err := c.doRaw(ctx, method, path, query, body)
	if err != nil {
		return err
	}
	if status >= 300 {
		return c.responseError(status, raw)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%s %s answered non-JSON (%s): %w\n%s", method, path, c.shown, err, raw)
	}
	return nil
}

func (c *adminClient) responseError(status int, raw []byte) error {
	var e struct {
		Error admin.Error `json:"error"`
	}
	if json.Unmarshal(raw, &e) == nil && e.Error.Message != "" {
		return &e.Error
	}
	return fmt.Errorf("%s answered HTTP %d: %s", c.shown, status, raw)
}

func (c *adminClient) Whoami(ctx context.Context) (admin.Whoami, error) {
	var out admin.Whoami
	return out, c.do(ctx, "GET", "/whoami", nil, nil, &out)
}

func (c *adminClient) CreateAdminToken(ctx context.Context, req admin.CreateAdminTokenRequest) (admin.CreatedAdminToken, error) {
	var out admin.CreatedAdminToken
	return out, c.do(ctx, "POST", "/admin-tokens", nil, req, &out)
}

func (c *adminClient) ListAdminTokens(ctx context.Context) (admin.AdminTokenList, error) {
	var out admin.AdminTokenList
	return out, c.do(ctx, "GET", "/admin-tokens", nil, nil, &out)
}

func (c *adminClient) RotateAdminToken(ctx context.Context, req admin.AdminTokenName) (admin.CreatedAdminToken, error) {
	var out admin.CreatedAdminToken
	return out, c.do(ctx, "POST", "/admin-tokens/"+url.PathEscape(req.Name)+"/rotate", nil, nil, &out)
}

func (c *adminClient) RevokeAdminToken(ctx context.Context, req admin.AdminTokenName) (admin.AdminToken, error) {
	var out admin.AdminToken
	return out, c.do(ctx, "POST", "/admin-tokens/"+url.PathEscape(req.Name)+"/revoke", nil, nil, &out)
}

func (c *adminClient) Settings(ctx context.Context) (admin.Settings, error) {
	var out admin.Settings
	return out, c.do(ctx, "GET", "/settings", nil, nil, &out)
}

func (c *adminClient) UpdateSettings(ctx context.Context, req admin.SettingsUpdate) (admin.Settings, error) {
	var out admin.Settings
	return out, c.do(ctx, "PATCH", "/settings", nil, req, &out)
}

func (c *adminClient) Audit(ctx context.Context, req admin.AuditQuery) (admin.AuditPage, error) {
	q := url.Values{}
	if req.After != 0 {
		q.Set("after", strconv.FormatInt(req.After, 10))
	}
	if req.Limit != 0 {
		q.Set("limit", strconv.Itoa(req.Limit))
	}
	if req.Latest {
		q.Set("latest", "true")
	}
	if req.Before != 0 {
		q.Set("before", strconv.FormatInt(req.Before, 10))
	}
	if req.Actor != "" {
		q.Set("actor", req.Actor)
	}
	if req.Action != "" {
		q.Set("action", req.Action)
	}
	var out admin.AuditPage
	return out, c.do(ctx, "GET", "/audit", q, nil, &out)
}

func (c *adminClient) AuditNames(ctx context.Context) (admin.AuditNames, error) {
	var out admin.AuditNames
	return out, c.do(ctx, "GET", "/audit/names", nil, nil, &out)
}

func (c *adminClient) ListPresets(ctx context.Context) (admin.PresetList, error) {
	var out admin.PresetList
	return out, c.do(ctx, "GET", "/presets", nil, nil, &out)
}

func (c *adminClient) AddUpstream(ctx context.Context, req admin.AddUpstreamRequest) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "POST", "/upstreams", nil, req, &out)
}

func (c *adminClient) ListUpstreams(ctx context.Context) (admin.UpstreamList, error) {
	var out admin.UpstreamList
	return out, c.do(ctx, "GET", "/upstreams", nil, nil, &out)
}

func (c *adminClient) GetUpstream(ctx context.Context, req admin.UpstreamRef) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "GET", "/upstreams/"+url.PathEscape(req.Ref), nil, nil, &out)
}

func (c *adminClient) UpdateUpstream(ctx context.Context, req admin.UpstreamUpdate) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "PATCH", "/upstreams/"+url.PathEscape(req.Ref), nil, req, &out)
}

func (c *adminClient) RemoveUpstream(ctx context.Context, req admin.UpstreamRef) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "DELETE", "/upstreams/"+url.PathEscape(req.Ref), nil, nil, &out)
}

func (c *adminClient) PlanUpstreamSync(ctx context.Context, req admin.UpstreamRef) (admin.UpstreamSyncPlan, error) {
	var out admin.UpstreamSyncPlan
	return out, c.do(ctx, "GET", "/upstreams/"+url.PathEscape(req.Ref)+"/sync", nil, nil, &out)
}

func (c *adminClient) SyncUpstream(ctx context.Context, req admin.UpstreamSyncRequest) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "POST", "/upstreams/"+url.PathEscape(req.Ref)+"/sync", nil, req, &out)
}

func (c *adminClient) AddCredential(ctx context.Context, req admin.AddCredentialRequest) (admin.Credential, error) {
	var out admin.Credential
	return out, c.do(ctx, "POST", "/credentials", nil, req, &out)
}

func (c *adminClient) UpdateCredential(ctx context.Context, req admin.CredentialUpdate) (admin.Credential, error) {
	var out admin.Credential
	return out, c.do(ctx, "PATCH", "/credentials/"+url.PathEscape(req.Ref), nil, req, &out)
}

func (c *adminClient) RemoveCredential(ctx context.Context, req admin.CredentialRef) (admin.Credential, error) {
	var out admin.Credential
	return out, c.do(ctx, "DELETE", "/credentials/"+url.PathEscape(req.Ref), nil, nil, &out)
}

func (c *adminClient) CompromiseCredential(ctx context.Context, req admin.CompromiseCredentialRequest) (admin.CompromisedCredential, error) {
	var out admin.CompromisedCredential
	return out, c.do(ctx, "POST", "/credentials/"+url.PathEscape(req.Ref)+"/compromise", nil, req, &out)
}

func (c *adminClient) CreateKey(ctx context.Context, req admin.CreateKeyRequest) (admin.CreatedKey, error) {
	var out admin.CreatedKey
	return out, c.do(ctx, "POST", "/keys", nil, req, &out)
}

func (c *adminClient) ListKeys(ctx context.Context, req admin.KeyQuery) (admin.KeyList, error) {
	q := url.Values{}
	if req.Name != "" {
		q.Set("name", req.Name)
	}
	var out admin.KeyList
	return out, c.do(ctx, "GET", "/keys", q, nil, &out)
}

func (c *adminClient) GetKey(ctx context.Context, req admin.KeyRef) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID), nil, nil, &out)
}

func (c *adminClient) Places(ctx context.Context, req admin.PlaceQuery) (admin.KeyPlaces, error) {
	q := url.Values{}
	if req.Kind != "" {
		q.Set("kind", req.Kind)
	}
	var out admin.KeyPlaces
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/places", q, nil, &out)
}

func (c *adminClient) UpdateKey(ctx context.Context, req admin.KeyUpdate) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "PATCH", "/keys/"+url.PathEscape(req.ID), nil, req, &out)
}

func (c *adminClient) DisableKey(ctx context.Context, req admin.ContainKeyRequest) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "POST", "/keys/"+url.PathEscape(req.ID)+"/disable", nil, req, &out)
}

func (c *adminClient) EnableKey(ctx context.Context, req admin.KeyRef) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "POST", "/keys/"+url.PathEscape(req.ID)+"/enable", nil, nil, &out)
}

func (c *adminClient) RevokeKey(ctx context.Context, req admin.ContainKeyRequest) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "POST", "/keys/"+url.PathEscape(req.ID)+"/revoke", nil, req, &out)
}

func (c *adminClient) RotateKey(ctx context.Context, req admin.RotateKeyRequest) (admin.RotatedKey, error) {
	var out admin.RotatedKey
	return out, c.do(ctx, "POST", "/keys/"+url.PathEscape(req.ID)+"/rotate", nil, req, &out)
}

func (c *adminClient) KeyClients(ctx context.Context, req admin.KeyRef) (admin.KeyClients, error) {
	var out admin.KeyClients
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/clients", nil, nil, &out)
}

func (c *adminClient) KeyCallers(ctx context.Context, req admin.KeyRef) (admin.KeyCallers, error) {
	var out admin.KeyCallers
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/callers", nil, nil, &out)
}

func (c *adminClient) PreviewKeyPolicy(ctx context.Context, req admin.PolicyPreviewRequest) (admin.PolicyPreview, error) {
	var out admin.PolicyPreview
	return out, c.do(ctx, "POST", "/keys/"+url.PathEscape(req.ID)+"/policy-preview", nil, req, &out)
}

func (c *adminClient) KeyRotations(ctx context.Context, req admin.KeyRef) (admin.KeyRotations, error) {
	var out admin.KeyRotations
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/rotations", nil, nil, &out)
}

func (c *adminClient) CreateCanary(ctx context.Context, req admin.CreateCanaryRequest) (admin.CreatedCanary, error) {
	var out admin.CreatedCanary
	return out, c.do(ctx, "POST", "/canaries", nil, req, &out)
}

func (c *adminClient) ListCanaries(ctx context.Context) (admin.CanaryList, error) {
	var out admin.CanaryList
	return out, c.do(ctx, "GET", "/canaries", nil, nil, &out)
}

func (c *adminClient) GetCanary(ctx context.Context, req admin.CanaryRef) (admin.Canary, error) {
	var out admin.Canary
	return out, c.do(ctx, "GET", "/canaries/"+url.PathEscape(req.ID), nil, nil, &out)
}

func (c *adminClient) UpdateCanary(ctx context.Context, req admin.CanaryUpdate) (admin.Canary, error) {
	var out admin.Canary
	return out, c.do(ctx, "PATCH", "/canaries/"+url.PathEscape(req.ID), nil, req, &out)
}

func (c *adminClient) ResetCanary(ctx context.Context, req admin.CanaryRef) (admin.Canary, error) {
	var out admin.Canary
	return out, c.do(ctx, "POST", "/canaries/"+url.PathEscape(req.ID)+"/reset", nil, nil, &out)
}

func (c *adminClient) ListIncidents(ctx context.Context, req admin.IncidentQuery) (admin.IncidentList, error) {
	q := url.Values{}
	if req.Open {
		q.Set("open", "true")
	}
	if req.Key != "" {
		q.Set("key", req.Key)
	}
	if req.Before != 0 {
		q.Set("before", strconv.FormatInt(req.Before, 10))
	}
	if req.Limit != 0 {
		q.Set("limit", strconv.Itoa(req.Limit))
	}
	var out admin.IncidentList
	return out, c.do(ctx, "GET", "/incidents", q, nil, &out)
}

func (c *adminClient) GetIncident(ctx context.Context, req admin.IncidentRef) (admin.IncidentDetail, error) {
	var out admin.IncidentDetail
	return out, c.do(ctx, "GET", "/incidents/"+strconv.FormatInt(req.ID, 10), nil, nil, &out)
}

func (c *adminClient) AckIncident(ctx context.Context, req admin.IncidentRef) (admin.Incident, error) {
	var out admin.Incident
	return out, c.do(ctx, "POST", "/incidents/"+strconv.FormatInt(req.ID, 10)+"/acknowledge", nil, nil, &out)
}

func (c *adminClient) ResolveIncident(ctx context.Context, req admin.ResolveIncidentRequest) (admin.Incident, error) {
	var out admin.Incident
	return out, c.do(ctx, "POST", "/incidents/"+strconv.FormatInt(req.ID, 10)+"/resolve", nil, req, &out)
}

func (c *adminClient) ThisWasMe(ctx context.Context, req admin.ThisWasMeRequest) (admin.ThisWasMeResult, error) {
	var out admin.ThisWasMeResult
	return out, c.do(ctx, "POST", "/incidents/"+strconv.FormatInt(req.ID, 10)+"/this-was-me", nil, req, &out)
}

func (c *adminClient) ListKnownSources(ctx context.Context, req admin.KnownSourceQuery) (admin.KnownSourceList, error) {
	q := url.Values{}
	if req.Key != "" {
		q.Set("key", req.Key)
	}
	var out admin.KnownSourceList
	return out, c.do(ctx, "GET", "/known-sources", q, nil, &out)
}

func (c *adminClient) AddKnownSource(ctx context.Context, req admin.AddKnownSourceRequest) (admin.KnownSource, error) {
	var out admin.KnownSource
	return out, c.do(ctx, "POST", "/known-sources", nil, req, &out)
}

func (c *adminClient) RemoveKnownSource(ctx context.Context, req admin.KnownSourceRef) (admin.KnownSource, error) {
	var out admin.KnownSource
	return out, c.do(ctx, "DELETE", "/known-sources/"+strconv.FormatInt(req.ID, 10), nil, nil, &out)
}

func (c *adminClient) ListPrices(ctx context.Context, req admin.PriceQuery) (admin.PriceList, error) {
	q := url.Values{}
	if req.Preset != "" {
		q.Set("preset", req.Preset)
	}
	if req.Model != "" {
		q.Set("model", req.Model)
	}
	var out admin.PriceList
	return out, c.do(ctx, "GET", "/prices", q, nil, &out)
}

func (c *adminClient) PriceDataStatus(ctx context.Context) (admin.PriceDataStatus, error) {
	var out admin.PriceDataStatus
	return out, c.do(ctx, "GET", "/prices/status", nil, nil, &out)
}

func (c *adminClient) SetPriceOverride(ctx context.Context, req admin.PriceOverrideSet) (admin.PriceOverride, error) {
	var out admin.PriceOverride
	return out, c.do(ctx, "PUT", "/price-overrides", nil, req, &out)
}

func (c *adminClient) RemovePriceOverride(ctx context.Context, req admin.PriceOverrideRef) (admin.PriceOverride, error) {
	q := url.Values{"model": {req.Model}}
	if req.Upstream != "" {
		q.Set("upstream", req.Upstream)
	}
	var out admin.PriceOverride
	return out, c.do(ctx, "DELETE", "/price-overrides", q, nil, &out)
}

func (c *adminClient) ImportPriceOverrides(ctx context.Context, req admin.PriceOverrideImport) (admin.PriceOverrideImportResult, error) {
	var out admin.PriceOverrideImportResult
	return out, c.do(ctx, "POST", "/price-overrides/import", nil, req, &out)
}

func (c *adminClient) Exposure(ctx context.Context) (admin.Exposure, error) {
	var out admin.Exposure
	return out, c.do(ctx, "GET", "/exposure", nil, nil, &out)
}

func (c *adminClient) Usage(ctx context.Context, req admin.UsageQuery) (admin.UsageSeries, error) {
	q := url.Values{}
	if req.Granularity != "" {
		q.Set("granularity", req.Granularity)
	}
	if req.Days != 0 {
		q.Set("days", strconv.Itoa(req.Days))
	}
	if req.Hours != 0 {
		q.Set("hours", strconv.Itoa(req.Hours))
	}
	if req.KeyID != "" {
		q.Set("key_id", req.KeyID)
	}
	var out admin.UsageSeries
	return out, c.do(ctx, "GET", "/usage", q, nil, &out)
}

func (c *adminClient) Events(ctx context.Context, req admin.EventQuery) (admin.EventPage, error) {
	q := url.Values{}
	for name, v := range map[string]string{"key": req.Key, "kind": req.Kind, "code": req.Code} {
		if v != "" {
			q.Set(name, v)
		}
	}
	if !req.Since.IsZero() {
		q.Set("since", req.Since.UTC().Format(time.RFC3339Nano))
	}
	if !req.Until.IsZero() {
		q.Set("until", req.Until.UTC().Format(time.RFC3339Nano))
	}
	if req.Before != 0 {
		q.Set("before", strconv.FormatInt(req.Before, 10))
	}
	if req.Limit != 0 {
		q.Set("limit", strconv.Itoa(req.Limit))
	}
	var out admin.EventPage
	return out, c.do(ctx, "GET", "/events", q, nil, &out)
}

func (c *adminClient) StreamEvents(ctx context.Context, req admin.EventStreamQuery) (admin.EventStream, error) {
	q := url.Values{}
	for name, v := range map[string]string{"key": req.Key, "kind": req.Kind, "code": req.Code} {
		if v != "" {
			q.Set(name, v)
		}
	}
	u := c.base + adminAPIPrefix + "/events/stream"
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	ctx, cancel := context.WithCancel(ctx)
	httpReq, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		cancel()
		return nil, err
	}
	if c.token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.token)
	}
	httpReq.Header.Set("Accept", "text/event-stream")
	resp, err := (&http.Client{Transport: c.tr}).Do(httpReq)
	if err != nil {
		cancel()
		return nil, fmt.Errorf("stream events (%s): %w", c.shown, err)
	}
	if resp.StatusCode >= 300 {
		defer cancel()
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, c.responseError(resp.StatusCode, raw)
	}
	st := &httpEventStream{out: make(chan admin.Event), cancel: cancel, body: resp.Body, shown: c.shown}
	go st.read(ctx)
	return st, nil
}

type httpEventStream struct {
	out    chan admin.Event
	cancel context.CancelFunc
	body   io.ReadCloser
	shown  string
	missed atomic.Int64
	err    atomic.Pointer[error]
}

func (s *httpEventStream) Events() <-chan admin.Event { return s.out }
func (s *httpEventStream) Missed() int64              { return s.missed.Load() }
func (s *httpEventStream) Close()                     { s.cancel() }

func (s *httpEventStream) Err() error {
	if e := s.err.Load(); e != nil {
		return *e
	}
	return nil
}

func (s *httpEventStream) read(ctx context.Context) {
	defer close(s.out)
	defer s.body.Close()
	sc := bufio.NewScanner(s.body)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	var event, data string
	for sc.Scan() {
		line := sc.Text()
		switch {
		case line == "":
			name, payload := event, data
			event, data = "", ""
			if payload == "" {
				continue
			}
			switch name {
			case "":
				var e admin.Event
				if err := json.Unmarshal([]byte(payload), &e); err != nil {
					err = fmt.Errorf("%s sent invalid event JSON: %w", s.shown, err)
					s.err.Store(&err)
					return
				}
				select {
				case s.out <- e:
				case <-ctx.Done():
					return
				}
			case "dropped":
				var d struct {
					Missed int64 `json:"missed"`
				}
				if json.Unmarshal([]byte(payload), &d) == nil {
					s.missed.Store(d.Missed)
				}
			}
		case strings.HasPrefix(line, "event:"):
			event = strings.TrimSpace(line[len("event:"):])
		case strings.HasPrefix(line, "data:"):
			data = strings.TrimPrefix(line[len("data:"):], " ")
		}
	}
	if err := sc.Err(); err != nil && ctx.Err() == nil && !errors.Is(err, io.EOF) {
		err = fmt.Errorf("event stream from %s broke: %w", s.shown, err)
		s.err.Store(&err)
	}
}

func (c *adminClient) Backup(ctx context.Context) (admin.Download, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", c.base+adminAPIPrefix+"/backup", nil)
	if err != nil {
		return admin.Download{}, err
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := (&http.Client{Transport: c.tr}).Do(req)
	if err != nil {
		return admin.Download{}, fmt.Errorf("backup (%s): %w", c.shown, err)
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return admin.Download{}, c.responseError(resp.StatusCode, raw)
	}
	name := ""
	if _, params, err := mime.ParseMediaType(resp.Header.Get("Content-Disposition")); err == nil {
		name = params["filename"]
	}
	return admin.Download{Name: name, Size: resp.ContentLength, Body: resp.Body}, nil
}

func (c *adminClient) Prune(ctx context.Context, req admin.PruneRequest) (admin.PruneResult, error) {
	var out admin.PruneResult
	return out, c.do(ctx, "POST", "/prune", nil, req, &out)
}

func (c *adminClient) UpdateStatus(ctx context.Context) (admin.UpdateStatus, error) {
	var out admin.UpdateStatus
	return out, c.do(ctx, "GET", "/update", nil, nil, &out)
}

func (c *adminClient) AddChannel(ctx context.Context, req admin.AddChannelRequest) (admin.CreatedChannel, error) {
	var out admin.CreatedChannel
	return out, c.do(ctx, "POST", "/channels", nil, req, &out)
}

func (c *adminClient) ListChannels(ctx context.Context) (admin.ChannelList, error) {
	var out admin.ChannelList
	return out, c.do(ctx, "GET", "/channels", nil, nil, &out)
}

func (c *adminClient) TestChannel(ctx context.Context, req admin.ChannelRef) (admin.ChannelTestResult, error) {
	var out admin.ChannelTestResult
	return out, c.do(ctx, "POST", "/channels/"+url.PathEscape(req.Ref)+"/test", nil, nil, &out)
}

func (c *adminClient) RemoveChannel(ctx context.Context, req admin.ChannelRef) (admin.Channel, error) {
	var out admin.Channel
	return out, c.do(ctx, "DELETE", "/channels/"+url.PathEscape(req.Ref), nil, nil, &out)
}

// Test-ergonomic wrappers for e2e tests.

func (c *adminClient) mustAddUpstream(t *testing.T, req admin.AddUpstreamRequest) admin.Upstream {
	t.Helper()
	got, err := c.AddUpstream(t.Context(), req)
	if err != nil {
		t.Fatalf("AddUpstream(%+v): %v", req.Name, err)
	}
	return got
}

func (c *adminClient) mustAddOpenAI(t *testing.T, secret string) admin.Upstream {
	t.Helper()
	return c.mustAddUpstream(t, admin.AddUpstreamRequest{
		Name:       "openai",
		Preset:     "openai",
		Credential: &admin.NewCredential{Secret: admin.Secret(secret)},
	})
}

func (c *adminClient) mustAddPlainUpstream(t *testing.T, name, host string, port int, settings admin.UpstreamSettings) admin.Upstream {
	t.Helper()
	settings.Host = ptr(host)
	settings.Port = ptr(port)
	settings.TLS = ptr(false)
	settings.Paths = ptr([]string{"* /**"})
	return c.mustAddUpstream(t, admin.AddUpstreamRequest{
		Name:             name,
		UpstreamSettings: settings,
		Credential:       &admin.NewCredential{Secret: sentinel},
	})
}

func (c *adminClient) mustGetUpstream(t *testing.T, ref string) admin.Upstream {
	t.Helper()
	got, err := c.GetUpstream(t.Context(), admin.UpstreamRef{Ref: ref})
	if err != nil {
		t.Fatalf("GetUpstream(%q): %v", ref, err)
	}
	return got
}

func (c *adminClient) mustCreateKey(t *testing.T, req admin.CreateKeyRequest) admin.CreatedKey {
	t.Helper()
	got, err := c.CreateKey(t.Context(), req)
	if err != nil {
		t.Fatalf("CreateKey(%q): %v", req.Name, err)
	}
	return got
}

func (c *adminClient) mustGetKey(t *testing.T, id string) admin.Key {
	t.Helper()
	got, err := c.GetKey(t.Context(), admin.KeyRef{ID: id})
	if err != nil {
		t.Fatalf("GetKey(%q): %v", id, err)
	}
	return got
}

func (c *adminClient) mustKeyByName(t *testing.T, name string) admin.Key {
	t.Helper()
	list, err := c.ListKeys(t.Context(), admin.KeyQuery{Name: name})
	if err != nil {
		t.Fatalf("ListKeys(name=%q): %v", name, err)
	}
	if len(list.Keys) != 1 {
		t.Fatalf("ListKeys(name=%q) returned %d keys, want 1: %+v", name, len(list.Keys), list.Keys)
	}
	return list.Keys[0]
}

func (c *adminClient) mustUpdateKey(t *testing.T, req admin.KeyUpdate) admin.Key {
	t.Helper()
	got, err := c.UpdateKey(t.Context(), req)
	if err != nil {
		t.Fatalf("UpdateKey(%q): %v", req.ID, err)
	}
	return got
}

func (c *adminClient) mustDisableKey(t *testing.T, req admin.ContainKeyRequest) admin.Key {
	t.Helper()
	got, err := c.DisableKey(t.Context(), req)
	if err != nil {
		t.Fatalf("DisableKey(%q): %v", req.ID, err)
	}
	return got
}

func (c *adminClient) mustEnableKey(t *testing.T, id string) admin.Key {
	t.Helper()
	got, err := c.EnableKey(t.Context(), admin.KeyRef{ID: id})
	if err != nil {
		t.Fatalf("EnableKey(%q): %v", id, err)
	}
	return got
}

func (c *adminClient) mustRevokeKey(t *testing.T, req admin.ContainKeyRequest) admin.Key {
	t.Helper()
	got, err := c.RevokeKey(t.Context(), req)
	if err != nil {
		t.Fatalf("RevokeKey(%q): %v", req.ID, err)
	}
	return got
}

func (c *adminClient) mustWaitPlace(t *testing.T, keyID, kind, value string) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		got, err := c.Places(t.Context(), admin.PlaceQuery{ID: keyID, Kind: kind})
		if err != nil {
			t.Fatalf("Places(%q, %q): %v", keyID, kind, err)
		}
		for _, pl := range got.Places {
			if pl.Value == value {
				return
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the %s %s never became a place of %s: %+v", kind, value, keyID, got.Places)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func (c *adminClient) mustOpenIncidents(t *testing.T) []admin.Incident {
	t.Helper()
	got, err := c.ListIncidents(t.Context(), admin.IncidentQuery{Open: true})
	if err != nil {
		t.Fatalf("ListIncidents(open=true): %v", err)
	}
	return got.Incidents
}

func (c *adminClient) mustWaitIncidents(t *testing.T, what string, want func([]admin.Incident) bool) []admin.Incident {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		got := c.mustOpenIncidents(t)
		if want(got) {
			return got
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: open incidents = %+v", what, got)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (c *adminClient) mustGetIncident(t *testing.T, id int64) admin.IncidentDetail {
	t.Helper()
	got, err := c.GetIncident(t.Context(), admin.IncidentRef{ID: id})
	if err != nil {
		t.Fatalf("GetIncident(%d): %v", id, err)
	}
	return got
}

func (c *adminClient) mustAckIncident(t *testing.T, id int64) admin.Incident {
	t.Helper()
	got, err := c.AckIncident(t.Context(), admin.IncidentRef{ID: id})
	if err != nil {
		t.Fatalf("AckIncident(%d): %v", id, err)
	}
	return got
}

func (c *adminClient) mustResolveIncident(t *testing.T, req admin.ResolveIncidentRequest) admin.Incident {
	t.Helper()
	got, err := c.ResolveIncident(t.Context(), req)
	if err != nil {
		t.Fatalf("ResolveIncident(%d): %v", req.ID, err)
	}
	return got
}

func (c *adminClient) mustAddWebhook(t *testing.T, name string, k *sink) string {
	t.Helper()
	created, err := c.AddChannel(t.Context(), admin.AddChannelRequest{
		Name:        name,
		Kind:        "webhook",
		URL:         admin.Secret(k.srv.URL + "/in/TOKEN-" + name),
		MinSeverity: "low",
	})
	if err != nil {
		t.Fatalf("AddChannel(%q): %v", name, err)
	}
	if created.SigningSecret == "" {
		t.Fatalf("AddChannel(%q) returned empty signing_secret", name)
	}
	return string(created.SigningSecret)
}

func (c *adminClient) mustCreateCanary(t *testing.T, req admin.CreateCanaryRequest) admin.CreatedCanary {
	t.Helper()
	got, err := c.CreateCanary(t.Context(), req)
	if err != nil {
		t.Fatalf("CreateCanary(%q): %v", req.Name, err)
	}
	return got
}

func (c *adminClient) mustGetCanary(t *testing.T, id string) admin.Canary {
	t.Helper()
	got, err := c.GetCanary(t.Context(), admin.CanaryRef{ID: id})
	if err != nil {
		t.Fatalf("GetCanary(%q): %v", id, err)
	}
	return got
}

func (c *adminClient) mustListCanaries(t *testing.T) admin.CanaryList {
	t.Helper()
	got, err := c.ListCanaries(t.Context())
	if err != nil {
		t.Fatalf("ListCanaries: %v", err)
	}
	return got
}

func (c *adminClient) mustUpdateCanary(t *testing.T, req admin.CanaryUpdate) admin.Canary {
	t.Helper()
	got, err := c.UpdateCanary(t.Context(), req)
	if err != nil {
		t.Fatalf("UpdateCanary(%q): %v", req.ID, err)
	}
	return got
}

func (c *adminClient) mustResetCanary(t *testing.T, id string) admin.Canary {
	t.Helper()
	got, err := c.ResetCanary(t.Context(), admin.CanaryRef{ID: id})
	if err != nil {
		t.Fatalf("ResetCanary(%q): %v", id, err)
	}
	return got
}

func (c *adminClient) mustSetPriceOverride(t *testing.T, req admin.PriceOverrideSet) admin.PriceOverride {
	t.Helper()
	got, err := c.SetPriceOverride(t.Context(), req)
	if err != nil {
		t.Fatalf("SetPriceOverride(%q, %q): %v", req.Upstream, req.Model, err)
	}
	return got
}

func (c *adminClient) mustListEvents(t *testing.T, q admin.EventQuery) admin.EventPage {
	t.Helper()
	got, err := c.Events(t.Context(), q)
	if err != nil {
		t.Fatalf("Events(%+v): %v", q, err)
	}
	return got
}

func (c *adminClient) mustStreamEvents(t *testing.T, q admin.EventStreamQuery) admin.EventStream {
	t.Helper()
	st, err := c.StreamEvents(t.Context(), q)
	if err != nil {
		t.Fatalf("StreamEvents(%+v): %v", q, err)
	}
	t.Cleanup(st.Close)
	return st
}

func (c *adminClient) mustUpdateSettings(t *testing.T, req admin.SettingsUpdate) admin.Settings {
	t.Helper()
	got, err := c.UpdateSettings(t.Context(), req)
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	return got
}

func (c *adminClient) mustCreateAdminToken(t *testing.T, name string) admin.CreatedAdminToken {
	t.Helper()
	got, err := c.CreateAdminToken(t.Context(), admin.CreateAdminTokenRequest{Name: name})
	if err != nil {
		t.Fatalf("CreateAdminToken(%q): %v", name, err)
	}
	return got
}

func (c *adminClient) mustBackupToFile(t *testing.T, path string) {
	t.Helper()
	dl, err := c.Backup(t.Context())
	if err != nil {
		t.Fatalf("Backup: %v", err)
	}
	defer dl.Body.Close()
	raw, err := io.ReadAll(dl.Body)
	if err != nil {
		t.Fatalf("Backup read: %v", err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatalf("Backup write %s: %v", path, err)
	}
}

func (c *adminClient) mustPrune(t *testing.T, req admin.PruneRequest) admin.PruneResult {
	t.Helper()
	got, err := c.Prune(t.Context(), req)
	if err != nil {
		t.Fatalf("Prune(%+v): %v", req, err)
	}
	return got
}

func (c *adminClient) mustListAudit(t *testing.T, q admin.AuditQuery) admin.AuditPage {
	t.Helper()
	got, err := c.Audit(t.Context(), q)
	if err != nil {
		t.Fatalf("Audit(%+v): %v", q, err)
	}
	return got
}

// behindKmanAPI starts kman in front of a mock upstream replaying a transcript,
// provisioning the upstream and virtual key over /admin/v1 without operational CLI calls.
func behindKmanAPI(t *testing.T, transcript string) *proxied {
	t.Helper()
	return behindKmanAPIWith(t, transcript, admin.UpstreamSettings{})
}

// behindKmanAPIAs is behindKmanAPI with an upstream on an LLM profile (asking
// streams for usage on the OpenAI profile, as its preset does).
func behindKmanAPIAs(t *testing.T, transcript, profile string) *proxied {
	t.Helper()
	settings := admin.UpstreamSettings{Profile: ptr(profile)}
	if profile == "openai" {
		settings.InjectUsage = ptr(true)
	}
	return behindKmanAPIWith(t, transcript, settings)
}

func behindKmanAPIWith(t *testing.T, transcript string, settings admin.UpstreamSettings) *proxied {
	t.Helper()
	h, s, api := serveWithAdmin(t)
	mock := newMock(t, transcript)
	api.mustAddPlainUpstream(t, "mock", mock.host, mock.port, settings)
	created := api.mustCreateKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "mock"})
	return &proxied{t: t, h: h, s: s, api: api, mock: mock, keyID: created.Key.ID, secret: string(created.Secret)}
}

// admin returns the /admin/v1 client for p, initializing it lazily if needed.
func (p *proxied) admin() *adminClient {
	p.t.Helper()
	if p.api == nil {
		p.api = p.h.adminClient(p.t, p.s)
	}
	return p.api
}

// id returns p's virtual key id, resolving "my-app" once if not yet known.
func (p *proxied) id() string {
	p.t.Helper()
	if p.keyID == "" {
		p.keyID = p.admin().mustKeyByName(p.t, "my-app").ID
	}
	return p.keyID
}

func TestAdminAPIHelperAuthAndTransport(t *testing.T) {
	t.Parallel()
	_, _, api := serveWithAdmin(t)

	who, err := api.Whoami(t.Context())
	if err != nil {
		t.Fatalf("Whoami: %v", err)
	}
	if who.Actor != "owner" {
		t.Errorf("Whoami actor = %q, want owner", who.Actor)
	}

	for name, tok := range map[string]string{
		"empty":   "",
		"invalid": "kma_notarealtoken",
	} {
		_, err := api.withToken(tok).Whoami(t.Context())
		var ae *admin.Error
		if !errors.As(err, &ae) || ae.Code != admin.CodeUnauthorized {
			t.Errorf("%s token Whoami err = %v, want *admin.Error(%q)", name, err, admin.CodeUnauthorized)
		}
	}

	status, hdr, raw, err := api.doRaw(t.Context(), "GET", "/whoami", nil, nil)
	if err != nil || status != http.StatusOK {
		t.Fatalf("doRaw GET /whoami = %d, %v (%s)", status, err, raw)
	}
	if hdr.Get("Cache-Control") != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", hdr.Get("Cache-Control"))
	}

	if runtime.GOOS != "windows" {
		uh := installed(t)
		usInit := uh.serve(t)
		uh.ensureAdminToken(t, usInit)
		stopServer(t, usInit)
		sock := shortUnixSocketPath(t)
		uh.editConfig(t, "admin_listen: 127.0.0.1:0", "admin_listen: unix:"+sock)
		us := uh.serve(t)
		uapi := uh.adminClient(t, us)
		uwho, err := uapi.Whoami(t.Context())
		if err != nil || uwho.Actor != "owner" {
			t.Fatalf("unix socket Whoami = %+v, %v", uwho, err)
		}
	}
}
