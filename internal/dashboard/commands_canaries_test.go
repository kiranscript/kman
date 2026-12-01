package dashboard

import (
	"net/url"
	"strconv"

	"github.com/kiranscript/kman/internal/store"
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
	// onCanary makes a canary, uses it, and opens a confirmation on its page.
	onCanary := func(action string, also ...func(d *live, id string)) func(*live) string {
		return func(d *live) string {
			id := d.canary("decoy", "a wiki page").Canary.ID
			d.useCanary(id, store.Evidence{Country: "NL"})
			for _, f := range also {
				f(d, id)
			}
			return keyPath(id) + "/" + action
		}
	}
	commandCases = append(commandCases,
		commandCase{name: "canary: arm again", calls: "ResetCanary", seed: onCanary("reset")},
		commandCase{name: "canary: revoke", calls: "RevokeKey", seed: onCanary("revoke"), typed: []string{"confirm_name", "decoy"}},
		commandCase{name: "canary: revoke with no open incident", calls: "RevokeKey", typed: []string{"confirm_name", "decoy"},
			seed: onCanary("revoke", func(d *live, _ string) { d.resolve(1, "confirmed") })},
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
