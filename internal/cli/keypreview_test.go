package cli_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/store"
)

func TestKeyUpdateWarnsAboutRequestsTheNewPolicyRefuses(t *testing.T) {
	in := withOpenAI(t)
	in.tryPolicy = func(_ string, _ int, policy string) func(method, path, model string) string {
		return func(_, _, model string) string {
			switch {
			case !strings.Contains(policy, "daily_cap_micro"):
				return ""
			case model == "":
				return "unmetered_request"
			}
			return "unknown_model_price"
		}
	}
	in.upgrade(t, profiles.Presets())
	in.kman(t, "key", "create", "my-app", "--upstream", "openai")
	id := in.keyID(t, "my-app")
	if err := in.store.Do(context.Background(), func(tx *store.Tx) error {
		row := func(operation, model string) store.EventRow {
			return store.EventRow{Time: t0.Add(-time.Hour), Kind: "request", KeyID: id, Operation: operation, Model: model, Status: 200}
		}
		return tx.AddEvents([]store.EventRow{row("GET /v1/models\x1b[2J", ""), row("POST /v1/chat/completions", "my-finetune"), row("POST /v1/chat/completions", "my-finetune")})
	}); err != nil {
		t.Fatal(err)
	}

	r := in.run(t, nil, "", "key", "update", "my-app", "--policy", `{"daily_cap_micro":5000000}`)
	if r.code != 0 || !strings.Contains(r.stdout, "Updated key my-app") {
		t.Fatalf("exit %d: %s%s", r.code, r.stdout, r.stderr)
	}
	for _, want := range []string{
		"Warning: this key made 3 requests in the last 7 days that its new policy refuses",
		"2 × model my-finetune: unknown_model_price",
		"kman price set my-finetune --upstream openai --input",
		"1 × GET /v1/models [2J: unmetered_request",
	} {
		if !strings.Contains(r.stderr, want) {
			t.Errorf("no %q in:\n%q", want, r.stderr)
		}
	}
	if r := in.run(t, nil, "", "key", "update", "my-app", "--note", "x"); strings.Contains(r.stderr, "Warning") {
		t.Errorf("a note warns: %s", r.stderr)
	}
}

func (in *install) keyID(t *testing.T, name string) string {
	t.Helper()
	var list admin.KeyList
	in.kmanJSON(t, &list, "key", "list")
	for _, k := range list.Keys {
		if k.Name == name {
			return k.ID
		}
	}
	t.Fatalf("no key %s", name)
	return ""
}
