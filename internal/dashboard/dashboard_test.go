package dashboard_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kiranscript/kman/internal/dashboard"
)

func TestDashboardRefusesPlainHTTPOffLoopback(t *testing.T) {
	for _, origin := range []string{"http://dashboard.example", "http://kman.localhost:8081/ui", "https://kman.example/#", "https://u:p@kman.example"} {
		if _, err := dashboard.ParseOrigin(origin, false); err == nil {
			t.Errorf("accepted %q", origin)
		}
	}
	if _, err := dashboard.ParseOrigin("", true); err == nil {
		t.Error("TLS without a configured dashboard.url")
	}
}

func TestDashboardRefusesAForeignHost(t *testing.T) {
	origin, err := dashboard.ParseOrigin("http://kman.localhost:8081", false)
	if err != nil {
		t.Fatal(err)
	}
	h := dashboard.New(origin, nil, dashboard.Options{}).Wrap(http.NotFoundHandler())
	for _, tc := range []struct {
		host   string
		status int
	}{
		{"another.example:8081", 421}, {"KMAN.LOCALHOST:8081", 200}, {"127.0.0.1:8081", 200}, {"kman.localhost", 200},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "http://"+tc.host+"/ui/login", nil))
		if w.Code != tc.status || w.Header().Get("Set-Cookie") != "" {
			t.Errorf("%s: status %d, headers %v", tc.host, w.Code, w.Header())
		}
		if tc.host != "KMAN.LOCALHOST:8081" && w.Header().Get("Clear-Site-Data") != "" {
			t.Errorf("%s would clear site data", tc.host)
		}
	}
}

func TestDashboardOriginUsesTheBrowsersIPv6Spelling(t *testing.T) {
	origin, err := dashboard.ParseOrigin("http://[0:0:0:0:0:0:0:1]:8081", false)
	if err != nil {
		t.Fatal(err)
	}
	if origin.String() != "http://[::1]:8081" {
		t.Errorf("dashboard origin = %s, want the browser's canonical IPv6 authority", origin.String())
	}
	h := dashboard.New(origin, nil, dashboard.Options{}).Wrap(http.NotFoundHandler())
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "http://[::1]:8081/ui/login", nil))
	if w.Code != 200 || w.Header().Get("Clear-Site-Data") == "" {
		t.Fatalf("canonical dashboard host: status %d, headers %v", w.Code, w.Header())
	}
}
