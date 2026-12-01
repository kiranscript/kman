package dashboard

import (
	"net/url"

	"github.com/kiranscript/kman/internal/admin"
)

func init() {
	// bare adds an upstream with no credential and opens its second step.
	bare := func(name, preset string) func(d *live) string {
		return func(d *live) string {
			u, err := d.svc.AddUpstream(d.asOwner(d.t.Context()), admin.AddUpstreamRequest{Name: name, Preset: preset})
			if err != nil {
				d.t.Fatal(err)
			}
			return newUpstreamPath + "/" + u.ID
		}
	}
	// adding fills the first step's form.
	adding := func(typed url.Values) func(*live) (string, url.Values) {
		return func(*live) (string, url.Values) {
			form := url.Values{"step": {"review"}}
			for name, v := range typed {
				form[name] = v
			}
			return newUpstreamPath, form
		}
	}
	// leaking seeds a credential with two keys and opens its compromise.
	leaking := func(d *live) string {
		u := d.upstream("openai")
		d.key("web", "openai", `{}`)
		d.key("worker", "openai", safePolicy)
		return "/ui/upstreams/openai/compromise/" + u.Credentials[0].ID
	}
	const secret = "sk-command-case-credential-0123456789"
	commandCases = append(commandCases,
		commandCase{name: "add an upstream from a preset", calls: "AddUpstream", review: adding(url.Values{"preset": {"anthropic"}})},
		commandCase{name: "add an upstream from a preset, at another address", calls: "AddUpstream",
			review: adding(url.Values{"preset": {"openai"}, "name": {"gateway"}, "base_url": {"http://127.0.0.1:9999/v1"}})},
		commandCase{name: "add a custom upstream", calls: "AddUpstream",
			review: adding(url.Values{"preset": {"custom"}, "name": {"mine"}, "base_url": {"https://api.example.com"}, "paths": {"GET /v1/things\n* /v2/**"}})},
		commandCase{name: "add a custom upstream with a port and a base path", calls: "AddUpstream",
			review: adding(url.Values{"preset": {"custom"}, "name": {"local"}, "base_url": {"http://localhost:11434/v1"}, "paths": {"POST /v1/chat/completions"}})},
		// The command's prompt is given the same secret.
		commandCase{name: "add a first credential", calls: "AddCredential", seed: bare("openai", "openai"), typed: []string{"secret", secret}, input: secret + "\n"},
		commandCase{name: "upstream page: credential compromise", calls: "CompromiseCredential", seed: leaking,
			typed: []string{"confirm_name", "openai-prod", "secret", secret}, input: secret + "\n"},
	)
}
