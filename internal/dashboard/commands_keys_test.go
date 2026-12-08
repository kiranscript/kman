package dashboard

import (
	"net/url"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

func init() {
	// on seeds a key, does what else the case needs, and opens a confirmation on
	// its page.
	on := func(action string, also ...func(d *live, key string)) func(*live) string {
		return func(d *live) string {
			d.upstream("openai")
			key := d.key("web", "openai", safePolicy).Key.ID
			for _, f := range also {
				f(d, key)
			}
			return "/ui/keys/" + key + "/" + action
		}
	}
	disabled := func(d *live, key string) {
		if _, err := d.svc.DisableKey(d.asOwner(d.t.Context()), containRequest(key)); err != nil {
			d.t.Fatal(err)
		}
	}
	// With an open incident, an action names it.
	incident := func(d *live, key string) {
		d.fire(key, "new_country", store.SeverityHigh, time.Minute, newCountry("FR"))
	}
	// reviewing fills the form of a new key, on an install with an upstream of two
	// credentials.
	reviewing := func(typed url.Values) func(*live) (string, url.Values) {
		return func(d *live) (string, url.Values) {
			d.upstream("openai")
			d.upstream("anthropic")
			d.credential("openai-eu", "openai")
			upstreams, err := d.svc.ListUpstreams(d.asOwner(d.t.Context()))
			if err != nil {
				d.t.Fatal(err)
			}
			form := url.Values{"step": {"review"}}
			for name, v := range typed {
				form[name] = v
			}
			for _, u := range upstreams.Upstreams {
				for _, c := range u.Credentials {
					if c.Name == typed.Get("credential") {
						form.Set("credential", c.ID)
					}
				}
			}
			return newKeyPath, form
		}
	}
	commandCases = append(commandCases,
		commandCase{name: "key page: disable", calls: "DisableKey", seed: on("disable")},
		commandCase{name: "key page: disable with an open incident", calls: "DisableKey", seed: on("disable", incident)},
		commandCase{name: "key page: enable", calls: "EnableKey", seed: on("enable", disabled)},
		commandCase{name: "key page: rotate", calls: "RotateKey", seed: on("rotate")},
		commandCase{name: "key page: rotate with a grace period", calls: "RotateKey", seed: on("rotate/24h")},
		commandCase{name: "key page: rotate with an open incident", calls: "RotateKey", seed: on("rotate", incident)},
		commandCase{name: "key page: revoke", calls: "RevokeKey", seed: on("revoke"), typed: []string{"confirm_name", "web"}},
		commandCase{name: "key page: revoke with an open incident", calls: "RevokeKey", seed: on("revoke", incident), typed: []string{"confirm_name", "web"}},
		commandCase{name: "create a key", calls: "CreateKey",
			review: reviewing(url.Values{"name": {"web"}, "credential": {"anthropic-prod"}})},
		commandCase{name: "create a key with everything", calls: "CreateKey",
			review: reviewing(url.Values{"name": {"ci"}, "credential": {"openai-eu"}, "ttl": {"7d"}, "note": {"Sam's CI; rm -rf $HOME"}, "tags": {"team:ci prod"}, "daily_cap": {"7.5"}})},
		commandCase{name: "create a key without a name", calls: "CreateKey",
			review: reviewing(url.Values{"credential": {"openai-prod"}, "ttl": {"365d"}})},
	)
}
