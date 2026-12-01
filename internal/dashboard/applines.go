package dashboard

// What an app is given to use a key: the lines of docs/sdks.md, for the page
// that shows a new key and every page that waits for its first request.

import (
	"net"
	"net/url"
	"strings"
)

// baseURLVariables are the variables an SDK reads its base URL from, by the
// variable it reads its key from, where docs/sdks.md names one. Any other app
// is told the base URL to configure.
var baseURLVariables = map[string]string{
	"OPENAI_API_KEY":    "OPENAI_BASE_URL",
	"ANTHROPIC_API_KEY": "ANTHROPIC_BASE_URL",
}

// keyNotShown stands where the key would, once it cannot be shown.
const keyNotShown = "<the key you saved when it was made>"

type appSetup struct {
	// lines set the app's environment, and "" for none.
	lines string
	// copyable says the lines are complete: they hold the key.
	copyable bool
	// baseURL is set when no line carries it.
	baseURL string
	// local says the base URL reaches kman only from its own machine.
	local bool
}

// appLines is what to give an app: sdkEnv is the variable its SDK reads the key
// from, "" for none, and baseURL the one its upstream's reads give. secret is
// the key, or "" once it cannot be shown.
func appLines(sdkEnv, baseURL, secret string) appSetup {
	a := appSetup{copyable: secret != "", local: reachesOnlyItsOwnMachine(baseURL)}
	if secret == "" {
		secret = keyNotShown
	}
	var lines []string
	if sdkEnv != "" {
		lines = append(lines, "export "+visible(sdkEnv)+"="+secret)
	}
	if name := baseURLVariables[sdkEnv]; name != "" && baseURL != "" {
		lines = append(lines, "export "+name+"="+shellWord(visible(baseURL)))
	} else {
		a.baseURL = baseURL
	}
	a.lines = strings.Join(lines, "\n")
	return a
}

func reachesOnlyItsOwnMachine(baseURL string) bool {
	u, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	return u.Hostname() == "localhost" || (ip != nil && ip.IsLoopback())
}
