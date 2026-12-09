package admin

import (
	"net"
	"net/url"
)

// baseURLVariables are the variables an SDK reads its base URL from, by the
// variable it reads its key from, where docs/sdks.md names one. Any other app
// is told the base URL to configure.
var baseURLVariables = map[string]string{
	"OPENAI_API_KEY":    "OPENAI_BASE_URL",
	"ANTHROPIC_API_KEY": "ANTHROPIC_BASE_URL",
}

// SDKBaseURLVariable is the variable an SDK reads its base URL from, given the
// one it reads its key from, or "" where kman knows none.
func SDKBaseURLVariable(sdkEnv string) string { return baseURLVariables[sdkEnv] }

// BaseURL is what to give an app as the address of kman for this key's
// upstream: the proxy origin and the upstream's SDK base path. It is "" when
// the proxy's address is not known.
func (k CreatedKey) BaseURL() string {
	if k.ProxyURL == "" {
		return ""
	}
	return k.ProxyURL + k.SDKBasePath
}

// ReachesOnlyItsOwnMachine says a base URL names this machine's loopback, so an
// app anywhere else cannot reach kman at it.
func ReachesOnlyItsOwnMachine(baseURL string) bool {
	u, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	return u.Hostname() == "localhost" || (ip != nil && ip.IsLoopback())
}
