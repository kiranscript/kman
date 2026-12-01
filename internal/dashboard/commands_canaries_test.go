package dashboard

import (
	"net/url"
	"strconv"
)

func init() {
	// adding fills the form of a new known source, for the key named, or "" for
	// every key.
	adding := func(kind, value, label, keyName string) func(d *live) (string, url.Values) {
		return func(d *live) (string, url.Values) {
			d.upstream("openai")
			id := d.key("web", "openai", safePolicy).Key.ID
			form := url.Values{"step": {"review"}, "kind": {kind}, "value": {value}, "label": {label}}
			if keyName != "" {
				form.Set("key", id)
			}
			return newSourcePath, form
		}
	}
	// planting fills the form of a new canary.
	planting := func(typed url.Values) func(d *live) (string, url.Values) {
		return func(*live) (string, url.Values) {
			form := url.Values{"step": {"review"}}
			for name, v := range typed {
				form[name] = v
			}
			return newCanaryPath, form
		}
	}
	commandCases = append(commandCases,
		commandCase{name: "create a canary", calls: "CreateCanary", review: planting(url.Values{"planted": {"a wiki page"}, "format": {"env"}})},
		commandCase{name: "create a canary with everything", calls: "CreateCanary", review: planting(url.Values{"name": {"deploy-env"},
			"planted": {"Sam's repo; rm -rf $HOME"}, "format": {"mcp"}, "var": {"ANTHROPIC_API_KEY"}, "base_url": {"https://kman.example.com"},
			"tags": {"team:ci, prod"}, "ignore": {"192.0.2.0/24, 198.51.100.7"}})},
		commandCase{name: "add a known source for every key", calls: "AddKnownSource", review: adding("asn", "AS3320", "Sam's provider; rm -rf $HOME", "")},
		commandCase{name: "add a known source for one key", calls: "AddKnownSource", review: adding("cidr", "203.0.113.7", "--the office", "web")},
		commandCase{name: "remove a known source", calls: "RemoveKnownSource", seed: func(d *live) string {
			d.known("country", "DE", "Office", "")
			return sourcesPath + "/" + strconv.FormatInt(d.known("client", "curl/8", "Health check", "").ID, 10) + "/remove"
		}},
	)
}
