package dashboard

import (
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// aLeak is an install with a key turned up in a new country: incident 1.
func aLeak(d *live) (keyID string) {
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy)
	d.key("worker", "openai", safePolicy)
	d.fire(k.Key.ID, "new_country", store.SeverityHigh, time.Minute, newCountry("FR"))
	return k.Key.ID
}

func init() {
	// on seeds a leak, does what else the case needs, and opens a confirmation.
	on := func(action string, also ...func(d *live, key string)) func(*live) string {
		return func(d *live) string {
			key := aLeak(d)
			for _, f := range also {
				f(d, key)
			}
			return "/ui/incidents/1/" + action
		}
	}
	disabled := func(d *live, key string) {
		if _, err := d.svc.DisableKey(d.asOwner(d.t.Context()), containRequest(key)); err != nil {
			d.t.Fatal(err)
		}
	}
	resolved := func(d *live, _ string) { d.resolve(1, "confirmed") }
	const replacement = "sk-the-replacement-credential-0123456789"
	commandCases = append(commandCases,
		commandCase{name: "acknowledge", calls: "AckIncident", seed: on("acknowledge")},
		commandCase{name: "this was me", calls: "ThisWasMe", seed: on("this-was-me")},
		commandCase{name: "this was me, every key", calls: "ThisWasMe", seed: on("this-was-me/every-key")},
		commandCase{name: "this was me, nothing added", calls: "ThisWasMe", seed: on("this-was-me/only")},
		commandCase{name: "disable", calls: "DisableKey", seed: on("disable")},
		commandCase{name: "disable once resolved", calls: "DisableKey", seed: on("disable", resolved)},
		commandCase{name: "enable", calls: "EnableKey", seed: on("enable", disabled)},
		commandCase{name: "rotate", calls: "RotateKey", seed: on("rotate")},
		commandCase{name: "rotate with a grace period", calls: "RotateKey", seed: on("rotate/7d")},
		commandCase{name: "revoke", calls: "RevokeKey", seed: on("revoke"), typed: []string{"confirm_name", "web"}},
		commandCase{name: "compromise", calls: "CompromiseCredential", seed: on("compromise"),
			typed: []string{"confirm_name", "openai-prod", "secret", replacement}, input: replacement + "\n"},
		commandCase{name: "compromise once resolved", calls: "CompromiseCredential", seed: on("compromise", resolved),
			typed: []string{"confirm_name", "openai-prod", "secret", replacement}, input: replacement + "\n"},
		commandCase{name: "resolve as confirmed", calls: "ResolveIncident", seed: on("resolve")},
		commandCase{name: "resolve as a false positive", calls: "ResolveIncident", seed: on("resolve/false-positive")},
	)
}
