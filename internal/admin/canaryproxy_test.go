package admin_test

import "testing"

// A snippet needs kman's address, so the list of canaries says where the proxy
// is, as far as the server knows.
func TestTheCanaryListSaysWhereTheProxyIs(t *testing.T) {
	in := newInstall(t)
	list, err := in.svc.ListCanaries(as("owner"))
	if err != nil || list.ProxyURL != "" {
		t.Fatalf("with no proxy listening: %q, %v", list.ProxyURL, err)
	}
	in.proxyURL = "http://127.0.0.1:8080"
	if list, err = in.svc.ListCanaries(as("owner")); err != nil || list.ProxyURL != in.proxyURL {
		t.Errorf("proxy_url = %q, %v", list.ProxyURL, err)
	}
}
