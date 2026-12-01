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
	commandCases = append(commandCases,
		commandCase{name: "add a known source for every key", calls: "AddKnownSource", review: adding("asn", "AS3320", "Sam's provider; rm -rf $HOME", "")},
		commandCase{name: "add a known source for one key", calls: "AddKnownSource", review: adding("cidr", "203.0.113.7", "--the office", "web")},
		commandCase{name: "remove a known source", calls: "RemoveKnownSource", seed: func(d *live) string {
			d.known("country", "DE", "Office", "")
			return sourcesPath + "/" + strconv.FormatInt(d.known("client", "curl/8", "Health check", "").ID, 10) + "/remove"
		}},
	)
}
