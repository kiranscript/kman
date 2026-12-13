package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// client is the admin API's one typed client: admin.API over /admin/v1.
// The server names the actor from the token, so the caller in ctx is not
// sent.
type client struct {
	base  string // such as http://127.0.0.1:8081, or http://kman for a socket
	shown string // the admin URL as the operator gave it
	token string
	hc    *http.Client
}

var _ admin.API = (*client)(nil)

const prefix = "/admin/v1"

// newClient returns a client for an admin URL: http://host:port,
// https://host:port, or unix:/abs/path for a Unix socket.
func newClient(adminURL, token string) (*client, error) {
	// No proxy: an admin token goes only where the operator pointed it.
	tr := &http.Transport{Proxy: nil, ForceAttemptHTTP2: true, IdleConnTimeout: 30 * time.Second}
	c := &client{shown: adminURL, token: token, hc: &http.Client{Transport: tr, Timeout: 30 * time.Second}}
	if path, ok := strings.CutPrefix(adminURL, "unix:"); ok {
		if !strings.HasPrefix(path, "/") && !isWindowsAbs(path) {
			return nil, fmt.Errorf("admin URL %q: a socket path must be absolute", adminURL)
		}
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		}
		c.base = "http://kman"
		return c, nil
	}
	u, err := url.Parse(adminURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" {
		return nil, fmt.Errorf("admin URL %q: use http://host:port, https://host:port or unix:/path/to/socket", adminURL)
	}
	c.base = u.Scheme + "://" + u.Host
	return c, nil
}

// isWindowsAbs reports whether p looks like C:\... or C:/...
func isWindowsAbs(p string) bool {
	return len(p) >= 3 && p[1] == ':' && (p[2] == '\\' || p[2] == '/')
}

// do sends one request and decodes the response into out. An error the
// server explains is returned as an *admin.Error.
func (c *client) do(ctx context.Context, method, path string, query url.Values, body, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	u := c.base + prefix + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, u, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return fmt.Errorf("cannot reach kman at %s (is kman serve running?): %w", c.shown, unwrapURLError(err))
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return fmt.Errorf("read the response from %s: %w", c.shown, err)
	}
	if resp.StatusCode >= 300 {
		return c.responseError(resp.Status, raw)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%s answered what is not the admin API's JSON: %w", c.shown, err)
	}
	return nil
}

// responseError is the error an answer with a failing status carries: the
// server's own, when it explained.
func (c *client) responseError(status string, raw []byte) error {
	var e struct {
		Error admin.Error `json:"error"`
	}
	if json.Unmarshal(raw, &e) == nil && e.Error.Message != "" {
		return &e.Error
	}
	return fmt.Errorf("%s answered %s: is it a kman admin listener?", c.shown, status)
}

func unwrapURLError(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return ue.Err
	}
	return err
}

func (c *client) CreateDashboardLoginLink(ctx context.Context, req admin.CreateDashboardLoginLinkRequest) (admin.DashboardLoginLink, error) {
	var out admin.DashboardLoginLink
	return out, c.do(ctx, "POST", "/dashboard/login-links", nil, req, &out)
}

func (c *client) Whoami(ctx context.Context) (admin.Whoami, error) {
	var out admin.Whoami
	return out, c.do(ctx, "GET", "/whoami", nil, nil, &out)
}

func (c *client) CreateAdminToken(ctx context.Context, req admin.CreateAdminTokenRequest) (admin.CreatedAdminToken, error) {
	var out admin.CreatedAdminToken
	return out, c.do(ctx, "POST", "/admin-tokens", nil, req, &out)
}

func (c *client) ListAdminTokens(ctx context.Context) (admin.AdminTokenList, error) {
	var out admin.AdminTokenList
	return out, c.do(ctx, "GET", "/admin-tokens", nil, nil, &out)
}

func (c *client) RotateAdminToken(ctx context.Context, req admin.AdminTokenName) (admin.CreatedAdminToken, error) {
	var out admin.CreatedAdminToken
	return out, c.do(ctx, "POST", "/admin-tokens/"+url.PathEscape(req.Name)+"/rotate", nil, nil, &out)
}

func (c *client) RevokeAdminToken(ctx context.Context, req admin.AdminTokenName) (admin.AdminToken, error) {
	var out admin.AdminToken
	return out, c.do(ctx, "POST", "/admin-tokens/"+url.PathEscape(req.Name)+"/revoke", nil, nil, &out)
}

func (c *client) Settings(ctx context.Context) (admin.Settings, error) {
	var out admin.Settings
	return out, c.do(ctx, "GET", "/settings", nil, nil, &out)
}

func (c *client) UpdateSettings(ctx context.Context, req admin.SettingsUpdate) (admin.Settings, error) {
	var out admin.Settings
	return out, c.do(ctx, "PATCH", "/settings", nil, req, &out)
}

func (c *client) ListPrices(ctx context.Context, req admin.PriceQuery) (admin.PriceList, error) {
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

func (c *client) PriceDataStatus(ctx context.Context) (admin.PriceDataStatus, error) {
	var out admin.PriceDataStatus
	return out, c.do(ctx, "GET", "/prices/status", nil, nil, &out)
}

func (c *client) Exposure(ctx context.Context) (admin.Exposure, error) {
	var out admin.Exposure
	return out, c.do(ctx, "GET", "/exposure", nil, nil, &out)
}

func (c *client) Usage(ctx context.Context, req admin.UsageQuery) (admin.UsageSeries, error) {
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

func (c *client) SetPriceOverride(ctx context.Context, req admin.PriceOverrideSet) (admin.PriceOverride, error) {
	var out admin.PriceOverride
	return out, c.do(ctx, "PUT", "/price-overrides", nil, req, &out)
}

func (c *client) RemovePriceOverride(ctx context.Context, req admin.PriceOverrideRef) (admin.PriceOverride, error) {
	q := url.Values{"model": {req.Model}}
	if req.Upstream != "" {
		q.Set("upstream", req.Upstream)
	}
	var out admin.PriceOverride
	return out, c.do(ctx, "DELETE", "/price-overrides", q, nil, &out)
}

func (c *client) ImportPriceOverrides(ctx context.Context, req admin.PriceOverrideImport) (admin.PriceOverrideImportResult, error) {
	var out admin.PriceOverrideImportResult
	return out, c.do(ctx, "POST", "/price-overrides/import", nil, req, &out)
}

func (c *client) Audit(ctx context.Context, req admin.AuditQuery) (admin.AuditPage, error) {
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

func (c *client) AuditNames(ctx context.Context) (admin.AuditNames, error) {
	var out admin.AuditNames
	return out, c.do(ctx, "GET", "/audit/names", nil, nil, &out)
}

func (c *client) AddUpstream(ctx context.Context, req admin.AddUpstreamRequest) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "POST", "/upstreams", nil, req, &out)
}

func (c *client) ListPresets(ctx context.Context) (admin.PresetList, error) {
	var out admin.PresetList
	return out, c.do(ctx, "GET", "/presets", nil, nil, &out)
}

func (c *client) ListUpstreams(ctx context.Context) (admin.UpstreamList, error) {
	var out admin.UpstreamList
	return out, c.do(ctx, "GET", "/upstreams", nil, nil, &out)
}

func (c *client) GetUpstream(ctx context.Context, req admin.UpstreamRef) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "GET", "/upstreams/"+url.PathEscape(req.Ref), nil, nil, &out)
}

func (c *client) UpdateUpstream(ctx context.Context, req admin.UpstreamUpdate) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "PATCH", "/upstreams/"+url.PathEscape(req.Ref), nil, req, &out)
}

func (c *client) RemoveUpstream(ctx context.Context, req admin.UpstreamRef) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "DELETE", "/upstreams/"+url.PathEscape(req.Ref), nil, nil, &out)
}

func (c *client) PlanUpstreamSync(ctx context.Context, req admin.UpstreamRef) (admin.UpstreamSyncPlan, error) {
	var out admin.UpstreamSyncPlan
	return out, c.do(ctx, "GET", "/upstreams/"+url.PathEscape(req.Ref)+"/sync", nil, nil, &out)
}

func (c *client) SyncUpstream(ctx context.Context, req admin.UpstreamSyncRequest) (admin.Upstream, error) {
	var out admin.Upstream
	return out, c.do(ctx, "POST", "/upstreams/"+url.PathEscape(req.Ref)+"/sync", nil, req, &out)
}

func (c *client) AddCredential(ctx context.Context, req admin.AddCredentialRequest) (admin.Credential, error) {
	var out admin.Credential
	return out, c.do(ctx, "POST", "/credentials", nil, req, &out)
}

func (c *client) UpdateCredential(ctx context.Context, req admin.CredentialUpdate) (admin.Credential, error) {
	var out admin.Credential
	return out, c.do(ctx, "PATCH", "/credentials/"+url.PathEscape(req.Ref), nil, req, &out)
}

func (c *client) RemoveCredential(ctx context.Context, req admin.CredentialRef) (admin.Credential, error) {
	var out admin.Credential
	return out, c.do(ctx, "DELETE", "/credentials/"+url.PathEscape(req.Ref), nil, nil, &out)
}

func (c *client) CreateKey(ctx context.Context, req admin.CreateKeyRequest) (admin.CreatedKey, error) {
	var out admin.CreatedKey
	return out, c.do(ctx, "POST", "/keys", nil, req, &out)
}

func (c *client) ListKeys(ctx context.Context, req admin.KeyQuery) (admin.KeyList, error) {
	q := url.Values{}
	if req.Name != "" {
		q.Set("name", req.Name)
	}
	var out admin.KeyList
	return out, c.do(ctx, "GET", "/keys", q, nil, &out)
}

func (c *client) GetKey(ctx context.Context, req admin.KeyRef) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID), nil, nil, &out)
}

func (c *client) Places(ctx context.Context, req admin.PlaceQuery) (admin.KeyPlaces, error) {
	q := url.Values{}
	if req.Kind != "" {
		q.Set("kind", req.Kind)
	}
	var out admin.KeyPlaces
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/places", q, nil, &out)
}

func (c *client) KeyClients(ctx context.Context, req admin.KeyRef) (admin.KeyClients, error) {
	var out admin.KeyClients
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/clients", nil, nil, &out)
}

func (c *client) KeyCallers(ctx context.Context, req admin.KeyRef) (admin.KeyCallers, error) {
	var out admin.KeyCallers
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/callers", nil, nil, &out)
}

func (c *client) KeyRotations(ctx context.Context, req admin.KeyRef) (admin.KeyRotations, error) {
	var out admin.KeyRotations
	return out, c.do(ctx, "GET", "/keys/"+url.PathEscape(req.ID)+"/rotations", nil, nil, &out)
}

func (c *client) CreateCanary(ctx context.Context, req admin.CreateCanaryRequest) (admin.CreatedCanary, error) {
	var out admin.CreatedCanary
	return out, c.do(ctx, "POST", "/canaries", nil, req, &out)
}

func (c *client) ListCanaries(ctx context.Context) (admin.CanaryList, error) {
	var out admin.CanaryList
	return out, c.do(ctx, "GET", "/canaries", nil, nil, &out)
}

func (c *client) GetCanary(ctx context.Context, req admin.CanaryRef) (admin.Canary, error) {
	var out admin.Canary
	return out, c.do(ctx, "GET", "/canaries/"+url.PathEscape(req.ID), nil, nil, &out)
}

func (c *client) UpdateCanary(ctx context.Context, req admin.CanaryUpdate) (admin.Canary, error) {
	var out admin.Canary
	return out, c.do(ctx, "PATCH", "/canaries/"+url.PathEscape(req.ID), nil, req, &out)
}

func (c *client) ResetCanary(ctx context.Context, req admin.CanaryRef) (admin.Canary, error) {
	var out admin.Canary
	return out, c.do(ctx, "POST", "/canaries/"+url.PathEscape(req.ID)+"/reset", nil, nil, &out)
}

func (c *client) DisableKey(ctx context.Context, req admin.ContainKeyRequest) (admin.Key, error) {
	return c.keyAction(ctx, req.ID, "disable", req)
}

func (c *client) EnableKey(ctx context.Context, req admin.KeyRef) (admin.Key, error) {
	return c.keyAction(ctx, req.ID, "enable", nil)
}

func (c *client) RevokeKey(ctx context.Context, req admin.ContainKeyRequest) (admin.Key, error) {
	return c.keyAction(ctx, req.ID, "revoke", req)
}

func (c *client) keyAction(ctx context.Context, id, action string, body any) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "POST", "/keys/"+url.PathEscape(id)+"/"+action, nil, body, &out)
}

func (c *client) PreviewKeyPolicy(ctx context.Context, req admin.PolicyPreviewRequest) (admin.PolicyPreview, error) {
	var out admin.PolicyPreview
	return out, c.do(ctx, "POST", "/keys/"+url.PathEscape(req.ID)+"/policy-preview", nil, req, &out)
}

func (c *client) UpdateKey(ctx context.Context, req admin.KeyUpdate) (admin.Key, error) {
	var out admin.Key
	return out, c.do(ctx, "PATCH", "/keys/"+url.PathEscape(req.ID), nil, req, &out)
}

// connect returns a client logged in from the credentials file or the
// environment.
func (c *call) connect() (*client, login, error) {
	l, err := c.login()
	if err != nil {
		return nil, login{}, err
	}
	cl, err := newClient(l.url, l.token)
	if l.demo {
		// On stderr, so that what a script reads is the answer alone.
		fmt.Fprintln(c.env.Stderr, demoNote)
	}
	return cl, l, err
}

// explain adds what to do to an error from the server.
func (c *call) explain(err error, l login) error {
	var ae *admin.Error
	if errors.As(err, &ae) && ae.Code == admin.CodeUnauthorized {
		return fmt.Errorf("%s (the token from %s): run kman login --admin-url %s with a live token", ae.Message, l.tokenFrom, l.url)
	}
	return err
}

// printJSON prints v as indented JSON.
func (c *call) printJSON(v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	_, err = c.env.Stdout.Write(append(b, '\n'))
	return err
}

// demoNote is said by every command that reaches kman demo's install.
const demoNote = "DEMO: this is kman demo's throwaway install, with a mock upstream and fake data."
