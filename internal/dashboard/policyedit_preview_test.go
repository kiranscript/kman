package dashboard

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// proxyRules stand in for the proxy's, which the dashboard may not import: a key
// with a spend cap is refused what names no model or a model with no price, one
// with a model list every other model, and one with paths of its own every other
// path.
func proxyRules(o *admin.Options) {
	o.TryPolicy = func(_ string, _ int, policy string) func(method, path, model string) string {
		capped := strings.Contains(policy, "cap_micro")
		listed, paths := strings.Contains(policy, "allowed_models"), strings.Contains(policy, "allowed_paths")
		return func(_, path, model string) string {
			switch {
			case paths && path != "/v1/chat/completions":
				return "path_not_allowed"
			case (capped || listed) && model == "":
				return "unmetered_request"
			case listed && model != "gpt-4o-mini":
				return "model_not_allowed"
			case capped && !strings.HasPrefix(model, "gpt-"):
				return "unknown_model_price"
			}
			return ""
		}
	}
}

// sent records that the key had n requests forwarded.
func (d *live) sent(key string, n int, operation, model string) {
	d.t.Helper()
	rows := make([]store.EventRow, n)
	for i := range rows {
		rows[i] = store.EventRow{Time: time.Now().Add(-time.Hour), Kind: "request", KeyID: key, Operation: operation, Model: model, Status: 200}
	}
	d.events(rows...)
}

func TestTheReviewOfANewCapSaysWhichOfTheKeysRequestsItWouldRefuse(t *testing.T) {
	d := serveInstall(t, proxyRules)
	d.upstream("openai")
	key := d.key("web", "openai", `{}`).Key.ID
	d.sent(key, 9, "GET /v1/models", "")
	d.sent(key, 5, "POST /v1/chat/completions", "my-finetune-xyz")
	d.sent(key, 20, "POST /v1/chat/completions", "gpt-4o-mini")
	o := d.operator()

	page := edit(t, o, key).review("daily_cap", "5").body
	said := warningsOn(page)
	for _, want := range []string{
		"This key made 14 requests in the last 7 days that this change would refuse",
		"9 × GET /v1/models", "403 unmetered_request",
		"5 × model my-finetune-xyz", "403 unknown_model_price",
	} {
		if !strings.Contains(said, want) {
			t.Errorf("the review does not say %q: %s", want, said)
		}
	}
	if !strings.Contains(page, "kman price set my-finetune-xyz --upstream openai --input") {
		t.Errorf("the review does not give the command that prices the model: %s", said)
	}
	if !strings.Contains(page, "button-danger") {
		t.Error("saving a change that refuses requests is not marked as one to think about")
	}

	// A change that refuses nothing the key sends says nothing of it.
	said = warningsOn(edit(t, o, key).review("rpm", "60").body)
	if strings.Contains(said, "would refuse") {
		t.Errorf("a rate limit is said to refuse requests: %s", said)
	}
}
