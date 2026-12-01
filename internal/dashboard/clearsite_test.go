package dashboard_test

import "testing"

// Security review of v0.3.0, L-2: a request another site made to a sign-in page
// was refused, with Clear-Site-Data on the refusal. The review tried to use it,
// with an <img> and a no-cors fetch from another site, and neither Chrome 159
// nor Firefox 161 cleared the origin's storage for it, so it was no way in; but
// a refusal has no business telling a browser to clear what it holds. Only a
// request that passes the checks clears.
func TestARefusedRequestToASignInPageClearsNothing(t *testing.T) {
	in := newInstall(t, testOrigin)
	link := in.mint(t, in.owner, "")
	for _, target := range []string{testOrigin + "/ui/login", link.String()} {
		for name, headers := range map[string]map[string]string{
			"cross-site image":    {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors"},
			"same-site frame":     {"Sec-Fetch-Site": "same-site", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate"},
			"cross-site form":     {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"},
			"foreign origin post": {"Origin": "http://kman.localhost:8082"},
		} {
			method := "GET"
			if name == "cross-site form" || name == "foreign origin post" {
				method = "POST"
			}
			w := in.request(method, target, "", headers)
			if w.Code != 403 {
				t.Errorf("%s %s: got %d, want a refusal", name, target, w.Code)
			}
			if got := w.Header().Get("Clear-Site-Data"); got != "" {
				t.Errorf("%s %s: the refusal says %q", name, target, got)
			}
		}
		// A request that passes still clears, as every sign-in response does.
		if w := in.request("GET", target, "", map[string]string{"Sec-Fetch-Site": "same-origin"}); w.Header().Get("Clear-Site-Data") == "" {
			t.Errorf("GET %s: a sign-in page that was served clears nothing", target)
		}
	}
}
