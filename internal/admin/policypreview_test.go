package admin_test

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/store"
)

// judge stands in for the proxy's rules, which admin may not import: with a
// capped policy it refuses what names no model or a model it cannot price, and
// with an allowlist of m alone every other model.
func judge(_ string, _ int, policy string) func(method, path, model string) string {
	return func(_, _, model string) string {
		switch {
		case !strings.Contains(policy, "daily_cap_micro") && !strings.Contains(policy, "allowed_models"):
			return ""
		case model == "":
			return "unmetered_request"
		case model != "m" && strings.Contains(policy, "allowed_models"):
			return "model_not_allowed"
		case model != "m":
			return "unknown_model_price"
		}
		return ""
	}
}

func TestAPolicyPreviewCountsWhatTheKeySentThatThePolicyWouldRefuse(t *testing.T) {
	in, _ := withCredential(t)
	in.tryPolicy = judge
	in.svc = in.service(profiles.Presets())
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	other := in.createKey(t, admin.CreateKeyRequest{Name: "other", Upstream: "openai"}).Key
	sent := func(key, kind, operation, model string, ago time.Duration) store.EventRow {
		return store.EventRow{Time: t0.Add(-ago), Kind: kind, KeyID: key, Operation: operation, Model: model, Status: 200}
	}
	in.addEvents(t,
		sent(k.ID, "request", "GET /v1/models", "", time.Hour),
		sent(k.ID, "request", "GET /v1/models", "", 2*time.Hour),
		sent(k.ID, "request", "GET /v1/models", "", 3*time.Hour),
		sent(k.ID, "request", "POST /v1/chat/completions", "my-finetune", time.Hour),
		sent(k.ID, "request", "POST /v1/embeddings", "my-finetune", time.Hour),
		sent(k.ID, "request", "POST /v1/chat/completions", "m", time.Hour),
		sent(k.ID, "request", "GET /v1/models", "", 8*days),    // before the week
		sent(k.ID, "blocked", "GET /v1/models", "", time.Hour), // already refused
		sent(other.ID, "request", "GET /v1/models", "", time.Hour),
	)
	before := audited(t, in)

	got, err := in.svc.PreviewKeyPolicy(as("owner"), admin.PolicyPreviewRequest{ID: k.ID, Policy: []byte(`{"daily_cap_micro":5000000}`)})
	if err != nil {
		t.Fatal(err)
	}
	want := admin.PolicyPreview{KeyID: k.ID, Since: t0.Add(-7 * days), Requests: 5, Refused: []admin.RefusedRequests{
		{Code: "unmetered_request", Operation: "GET /v1/models", Requests: 3},
		{Code: "unknown_model_price", Model: "my-finetune", Requests: 2},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("preview = %+v, want %+v", got, want)
	}
	if after := audited(t, in); !reflect.DeepEqual(after, before) {
		t.Errorf("a preview wrote to the audit log: %+v", after)
	}

	// What the key's own policy refuses already is not what the change refuses.
	if _, err := in.svc.UpdateKey(as("owner"), admin.KeyUpdate{ID: k.ID, Policy: []byte(`{"daily_cap_micro":5000000}`)}); err != nil {
		t.Fatal(err)
	}
	got, err = in.svc.PreviewKeyPolicy(as("owner"), admin.PolicyPreviewRequest{ID: k.ID, Policy: []byte(`{"daily_cap_micro":1000000}`)})
	if err != nil || got.Requests != 0 || len(got.Refused) != 0 {
		t.Errorf("a lower cap on a capped key = %+v, %v", got, err)
	}

	if _, err := in.svc.PreviewKeyPolicy(as("owner"), admin.PolicyPreviewRequest{ID: k.ID, Policy: []byte(`{"nonsense":1}`)}); code(err) != admin.CodeInvalid {
		t.Errorf("a policy kman does not take = %v", err)
	}
	if _, err := in.svc.PreviewKeyPolicy(as("owner"), admin.PolicyPreviewRequest{ID: "no-such-key", Policy: []byte(`{}`)}); code(err) != admin.CodeNotFound {
		t.Errorf("a key that does not exist = %v", err)
	}
}

func audited(t *testing.T, in *install) []admin.AuditEntry {
	t.Helper()
	page, err := in.svc.Audit(as("owner"), admin.AuditQuery{})
	if err != nil {
		t.Fatal(err)
	}
	return page.Entries
}
