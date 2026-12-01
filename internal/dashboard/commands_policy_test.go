package dashboard

import "net/url"

func init() {
	// editingForm fills the policy form of a key, as a browser would send it.
	editingForm := func(policy string, typed ...string) func(*live) (string, url.Values) {
		return func(d *live) (string, url.Values) {
			d.upstream("openai")
			key := d.key("web", "openai", policy).Key.ID
			e := edit(d.t, d.operator(), key)
			for i := 0; i < len(typed); i += 2 {
				e.form.Set(typed[i], typed[i+1])
			}
			return e.path, e.form
		}
	}
	commandCases = append(commandCases,
		commandCase{name: "edit a key's policy", calls: "UpdateKey",
			review: editingForm(everyField, "daily_cap", "7.5", "countries", "fr", "models", "gpt-4o-mini\no'brien-$HOME*", "rpm", "")},
		commandCase{name: "edit a key's policy down to nothing", calls: "UpdateKey",
			review: editingForm(`{"rpm_limit":5}`, "rpm", "")},
		commandCase{name: "edit a key's expiry", calls: "UpdateKey", review: editingForm(safePolicy, "ttl", "30d")},
		commandCase{name: "edit a key's policy and expiry", calls: "UpdateKey",
			review: editingForm(safePolicy, "paths", "POST /v1/embeddings\n* /v1/chat/**", "percents", "25,75", "monthly_budget", "8", "ttl", "7d")},
	)
}
