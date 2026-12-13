package e2e_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// thingWith makes the lifecycle tests' request with this virtual key.
func (p *proxied) thingWith(secret string) (*http.Response, string) {
	p.t.Helper()
	return sendThrough(p.t, p.s, "POST", "/v1/things", strings.NewReader("{}"), http.Header{"Authorization": {"Bearer " + secret}})
}

func (p *proxied) wantThing(secret, which string) {
	p.t.Helper()
	if resp, body := p.thingWith(secret); resp.StatusCode != 201 {
		p.t.Errorf("%s: %d %s, want it to work", which, resp.StatusCode, body)
	}
}

func (p *proxied) wantNoThing(secret, which string) {
	p.t.Helper()
	resp, body := p.thingWith(secret)
	wantError(p.t, resp, body, 401, "invalid_key")
	if resp.StatusCode == 201 {
		p.t.Errorf("%s works: %s", which, body)
	}
}

func (p *proxied) rotate() admin.RotatedKey {
	p.t.Helper()
	return p.rotateKey(0)
}

func (p *proxied) rotateKey(graceSeconds int64) admin.RotatedKey {
	p.t.Helper()
	got, err := p.admin().RotateKey(p.t.Context(), admin.RotateKeyRequest{ID: p.id(), GraceSeconds: graceSeconds})
	if err != nil {
		p.t.Fatalf("RotateKey(%s, grace=%d): %v", p.id(), graceSeconds, err)
	}
	if got.Secret == "" {
		p.t.Fatalf("RotateKey(%s) returned no secret: %+v", p.id(), got)
	}
	return got
}

// E2E containment: rotate with a grace keeps both secrets for the grace, with no
// restart and no wait for anything but the grace itself, and then only the new one.
func TestRotatingWithAGraceKeepsBothSecretsForTheGraceAndThenOnlyTheNewOne(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json-thrice")
	id := p.id()
	old := p.secret

	got := p.rotateKey(3)
	secret := string(got.Secret)
	if got.Key.ID != id || secret == old || !strings.HasPrefix(secret, "kmn_"+id+"_") {
		t.Fatalf("rotated = %+v, want a new secret for key %s", got, id)
	}
	if got.PreviousValidUntil == nil {
		t.Fatalf("rotated with grace has nil previous_valid_until: %+v", got)
	}

	p.wantThing(old, "the old secret in its grace")
	p.wantThing(secret, "the new secret in the grace")
	deadline := got.PreviousValidUntil.Add(300 * time.Millisecond)
	for d := time.Until(deadline); d > 0; d = time.Until(deadline) {
		time.Sleep(d)
	}
	p.wantNoThing(old, "the old secret after the grace")
	p.wantThing(secret, "the new secret after the grace")
	if n := len(p.mock.requests()); n != 3 {
		t.Errorf("the upstream got %d requests, want the 3 made with a working secret", n)
	}
	if k := p.admin().mustGetKey(t, id); k.ID != id {
		t.Errorf("the key is now %s, want %s: a rotation keeps the key", k.ID, id)
	}
}

func TestRotatingWithNoGraceStopsTheOldSecretAtTheNextRequest(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json")
	old := p.secret
	got := p.rotateKey(0)
	if got.PreviousValidUntil != nil {
		t.Errorf("a rotation with no grace has no previous secret: %+v", got)
	}
	p.wantNoThing(old, "the old secret")
	p.wantThing(string(got.Secret), "the new secret")
}

// F4: keman's rotation made a new key, which reset the spend and the learning
// period. kman rotates the secret and keeps the key, so nothing resets.
func TestRegression_F4_RotationKeepsTheKeyItsSpendAndItsPolicy(t *testing.T) {
	t.Parallel()
	p := behindKmanAPIAs(t, "openai-chat", "openai")
	p.setPrices("gpt-4o-mini")
	p.setPolicy(`{"daily_cap_micro":5000000}`)
	if resp, b := p.chat(chatRequest); resp.StatusCode != 200 {
		t.Fatalf("chat: %d %s", resp.StatusCode, b)
	}
	before := p.settled(1)
	if before.Spend == nil || before.Spend.Today.CostMicro == 0 {
		t.Fatalf("the request cost nothing: %+v", before.Spend)
	}
	id := p.id()

	p.rotateKey(0)

	after := p.spend()
	if after.Spend == nil || after.Spend.Today != before.Spend.Today || after.Spend.Month != before.Spend.Month {
		t.Errorf("spend after rotation = %+v, want what it was, %+v", after.Spend, before.Spend)
	}
	if string(after.Policy) != string(before.Policy) || after.Spend.Today.CapMicro != 5000000 {
		t.Errorf("policy after rotation = %s, cap %d", after.Policy, after.Spend.Today.CapMicro)
	}
	if k := p.admin().mustGetKey(t, id); k.ID != id {
		t.Errorf("the key is now %s, want %s", k.ID, id)
	}
	list, err := p.admin().ListKeys(t.Context(), admin.KeyQuery{})
	if err != nil {
		t.Fatalf("ListKeys: %v", err)
	}
	if len(list.Keys) != 1 {
		t.Errorf("a rotation left %d keys, want 1: %+v", len(list.Keys), list.Keys)
	}
}

// E2E containment: a credential compromise rotates every key on the credential.
func TestACredentialCompromiseRotatesEveryKeyOnTheCredential(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json-twice")
	other := string(p.admin().mustCreateKey(t, admin.CreateKeyRequest{Name: "other-app", Upstream: "mock"}).Secret)
	mine := p.secret
	const replaced = "sk-live-e2e-replacement-0123456789abcdefQRST"

	status, _, raw, err := p.admin().doRaw(t.Context(), "POST", "/credentials/mock/compromise", nil, admin.CompromiseCredentialRequest{
		Secret: replaced,
	})
	if err != nil || status != http.StatusOK {
		t.Fatalf("POST /credentials/mock/compromise = %d, %v (%s)", status, err, raw)
	}
	var got admin.CompromisedCredential
	if err := json.Unmarshal(raw, &got); err != nil || len(got.RotatedKeys) != 2 {
		t.Fatalf("compromise response = %q: %v", raw, err)
	}
	if strings.Contains(string(raw), replaced) {
		t.Errorf("the output holds the credential: %s", raw)
	}

	p.wantNoThing(mine, "my-app's old secret")
	p.wantNoThing(other, "other-app's old secret")
	if n := len(p.mock.requests()); n != 0 {
		t.Fatalf("the upstream got %d requests from old secrets", n)
	}
	for _, r := range got.RotatedKeys {
		p.wantThing(string(r.Secret), "the new secret of key "+r.Key.ID)
	}
	for _, r := range p.mock.requests() {
		if r.Header.Get("Authorization") != "Bearer "+replaced {
			t.Errorf("the upstream was sent %q, want the replacement credential", r.Header.Get("Authorization"))
		}
	}
}
