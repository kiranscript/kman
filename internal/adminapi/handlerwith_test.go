package adminapi_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/adminapi"
)

func TestHandlerWithMountsSharedRoutesWithPluggableAuth(t *testing.T) {
	s := newServer(t)
	var seen []adminapi.RouteInfo
	h := adminapi.HandlerWith("/ui/api/v1", s.svc, slog.New(slog.DiscardHandler), func(w http.ResponseWriter, r *http.Request, info adminapi.RouteInfo) (context.Context, bool) {
		seen = append(seen, info)
		if info.ID == "createAdminToken" && r.Header.Get("X-Step-Up") != "yes" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"error":{"code":"step_up_required","message":"step-up required"}}`)
			return nil, false
		}
		return admin.WithCaller(r.Context(), admin.Caller{Actor: "operator", ClientIP: "198.51.100.10"}), true
	})

	// Unauthenticated / step-up refused route stops before service execution.
	req := httptest.NewRequest("POST", "/ui/api/v1/admin-tokens", strings.NewReader(`{"name":"blocked"}`))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("blocked createAdminToken = %d %s, want 403", w.Code, w.Body.String())
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", w.Header().Get("Cache-Control"))
	}

	// Verify token was not created.
	reqList := httptest.NewRequest("GET", "/ui/api/v1/admin-tokens", nil)
	wList := httptest.NewRecorder()
	h.ServeHTTP(wList, reqList)
	if wList.Code != http.StatusOK {
		t.Fatalf("listAdminTokens = %d %s, want 200", wList.Code, wList.Body.String())
	}
	var list admin.AdminTokenList
	if err := json.Unmarshal(wList.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Tokens) != 1 || list.Tokens[0].Name != "owner" {
		t.Fatalf("tokens = %+v, want only owner", list.Tokens)
	}

	// Authorized request propagates Caller into service (and audit log).
	reqOK := httptest.NewRequest("POST", "/ui/api/v1/admin-tokens", strings.NewReader(`{"name":"from-ui"}`))
	reqOK.Header.Set("X-Step-Up", "yes")
	wOK := httptest.NewRecorder()
	h.ServeHTTP(wOK, reqOK)
	if wOK.Code != http.StatusCreated {
		t.Fatalf("allowed createAdminToken = %d %s, want 201", wOK.Code, wOK.Body.String())
	}

	audit, err := s.svc.Audit(admin.WithCaller(t.Context(), admin.Caller{Actor: "owner"}), admin.AuditQuery{Action: "admin_token.create"})
	if err != nil || len(audit.Entries) != 2 || audit.Entries[1].Actor != "operator" || audit.Entries[1].ClientIP != "198.51.100.10" {
		t.Fatalf("audit = %+v, err=%v; want operator from 198.51.100.10", audit.Entries, err)
	}

	// Check RouteInfo passed to AuthFunc.
	if len(seen) != 3 ||
		seen[0] != (adminapi.RouteInfo{ID: "createAdminToken", Method: "POST", Path: "/admin-tokens"}) ||
		seen[1] != (adminapi.RouteInfo{ID: "listAdminTokens", Method: "GET", Path: "/admin-tokens"}) ||
		seen[2] != (adminapi.RouteInfo{ID: "createAdminToken", Method: "POST", Path: "/admin-tokens"}) {
		t.Errorf("seen RouteInfo = %+v", seen)
	}

	// Path-parameterized route passes RouteInfo.Path template.
	reqRot := httptest.NewRequest("POST", "/ui/api/v1/admin-tokens/from-ui/rotate", nil)
	wRot := httptest.NewRecorder()
	h.ServeHTTP(wRot, reqRot)
	if wRot.Code != http.StatusOK {
		t.Fatalf("rotateAdminToken = %d %s, want 200", wRot.Code, wRot.Body.String())
	}
	if got := seen[len(seen)-1]; got != (adminapi.RouteInfo{ID: "rotateAdminToken", Method: "POST", Path: "/admin-tokens/{name}/rotate"}) {
		t.Errorf("rotate RouteInfo = %+v", got)
	}

	// OpenAPI document and unknown route under prefix work cleanly.
	wDoc := httptest.NewRecorder()
	h.ServeHTTP(wDoc, httptest.NewRequest("GET", "/ui/api/v1/openapi.json", nil))
	if wDoc.Code != http.StatusOK || !strings.Contains(wDoc.Body.String(), `"openapi": "3.1.0"`) {
		t.Errorf("GET /ui/api/v1/openapi.json = %d", wDoc.Code)
	}
	w404 := httptest.NewRecorder()
	h.ServeHTTP(w404, httptest.NewRequest("GET", "/ui/api/v1/no-such-route", nil))
	if w404.Code != http.StatusNotFound {
		t.Errorf("GET unknown = %d, want 404", w404.Code)
	}
}

func TestBearerHandlerRejectsCookiesOnEveryRoute(t *testing.T) {
	s := newServer(t)
	raw, err := adminapi.OpenAPI()
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]struct {
			OperationID string `json:"operationId"`
		} `json:"paths"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	h := adminapi.Handler(s.svc, slog.New(slog.DiscardHandler))
	for path, methods := range doc.Paths {
		if path == "/admin/v1/openapi.json" {
			continue
		}
		target := strings.NewReplacer("{name}", "owner", "{ref}", "openai", "{id}", "1").Replace(path)
		for method := range methods {
			req := httptest.NewRequest(strings.ToUpper(method), target, nil)
			req.AddCookie(&http.Cookie{Name: "kman_session_8081", Value: s.owner})
			req.AddCookie(&http.Cookie{Name: "__Host-kman_session_443", Value: s.owner})
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != http.StatusUnauthorized {
				t.Errorf("%s %s with cookie got %d, want 401", strings.ToUpper(method), target, w.Code)
			}
		}
	}
}
