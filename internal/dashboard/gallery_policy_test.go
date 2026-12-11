package dashboard

// The states of a key's policy form, which the accessibility test reads and the
// screenshots show.

import (
	"encoding/json"
	"net/url"
	"strconv"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// editing opens the policy form of a key of aKeyring.
func editingAKey(b *browser, name string) (*live, string) {
	d := serveDashboard(b.t)
	ids := aKeyring(d)
	b.signIn(d)
	b.open(d, "/ui/keys/"+ids[name]+"/edit")
	return d, ids[name]
}

// fill types values into the policy form, as they would be typed.
func (b *browser) fill(typed url.Values) {
	b.t.Helper()
	for name := range typed {
		b.choose(`#policy-`+name, typed.Get(name))
	}
}

// reviewPolicy sends the filled form and waits for what comes back.
func (b *browser) reviewPolicy(until string) {
	b.t.Helper()
	b.settled()
	b.click(`#policy-form button[type="submit"]`)
	b.until("the answer", until)
}

const (
	policyReview   = `!!document.querySelector('.pane-body [data-confirm]')`
	policyConflict = `!!document.querySelector('.pane-body .edit-conflict')`
)

func init() {
	form := func(name string) func(b *browser) {
		return func(b *browser) { editingAKey(b, name) }
	}
	reviewed := func(name string, typed url.Values, until string) func(b *browser) {
		return func(b *browser) {
			editingAKey(b, name)
			b.fill(typed)
			b.reviewPolicy(until)
		}
	}
	// changedUnder opens the form, types into it, and changes the key elsewhere.
	changedUnder := func(b *browser) (*live, string) {
		d, id := editingAKey(b, "web-chat-prod")
		b.liveUpdates()
		b.fill(url.Values{"daily_cap": {"25"}, "countries": {"DE"}})
		d.update(id, admin.KeyUpdate{Policy: json.RawMessage(`{"allowed_cidrs":["198.51.100.0/24"],"daily_cap_micro":3000000,"rpm_limit":5}`)})
		b.until("the word", elsewhereShown+` !== ''`)
		return d, id
	}
	at("key-edit", form("web-chat-prod"))
	at("key-edit-open-key", form("notebook-experiments"))
	at("key-edit-unmetered", form("repo-bot"))
	// The networks the key was forwarded from, offered under Allowed networks,
	// and with client addresses off, what turning them on would do.
	suggesting := func(on bool) func(b *browser) {
		return func(b *browser) {
			d := serveDashboard(b.t)
			ids := aKeyring(d)
			id := ids["notebook-experiments"]
			d.from(id, "request", "45.33.7.7", 412, 12*24*time.Hour)
			d.from(id, "request", "2001:db8:85a3:8d3:1319:8a2e:370:7348", 1, time.Hour)
			if _, err := d.svc.UpdateSettings(d.asOwner(b.t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
				b.t.Fatal(err)
			}
			b.signIn(d)
			b.open(d, "/ui/keys/"+id+"/edit/cidrs")
		}
	}
	at("key-edit-networks", suggesting(true))
	at("key-edit-networks-withheld", suggesting(false))
	at("key-edit-disabled", form("old-importer"))
	at("key-edit-expired", form("demo-day"))
	at("key-edit-invalid", reviewed("web-chat-prod", url.Values{"daily_cap": {"ten"}, "cidrs": {"203.0.113.5/24"}, "rpm": {"0"}},
		`!!document.querySelector('.pane-body .field-error')`))
	at("key-edit-unchanged", reviewed("web-chat-prod", nil, `!!document.querySelector('.pane-body .form-problem')`))
	at("key-edit-review", reviewed("support-bot", url.Values{"daily_cap": {"25"}, "monthly_cap": {"400"}, "models": {"gpt-5.4*"}, "ttl": {"90d"}}, policyReview))
	at("key-edit-review-refuses", func(b *browser) {
		d := serveInstall(b.t, proxyRules)
		id := aKeyring(d)["support-bot"]
		d.update(id, admin.KeyUpdate{Policy: json.RawMessage(`{}`)})
		d.sent(id, 9, "GET /v1/models", "")
		d.sent(id, 5, "POST /v1/chat/completions", "ft:gpt-4o-mini:acme-corporation:support-triage:9xQ2LmNz")
		for i := range refusedShown {
			d.sent(id, 1, "GET /v1/files/file-"+strconv.Itoa(i), "")
		}
		d.sent(id, 4, "POST /v1/chat/completions", "my-finetune-xyz")
		b.signIn(d)
		b.open(d, "/ui/keys/"+id+"/edit")
		b.fill(url.Values{"daily_cap": {"5"}})
		b.reviewPolicy(policyReview)
	})
	at("key-edit-review-at-risk", reviewed("support-bot", url.Values{"daily_cap": {""}, "cidrs": {""}}, policyReview))
	at("key-edit-review-unmetered", reviewed("repo-bot", url.Values{"daily_cap": {"5"}}, policyReview))
	at("key-edit-changed-elsewhere", func(b *browser) { changedUnder(b) })
	at("key-edit-conflict", func(b *browser) {
		changedUnder(b)
		b.reviewPolicy(policyConflict)
	})
	at("key-edit-saved", func(b *browser) {
		reviewed("support-bot", url.Values{"rpm": {"60"}}, policyReview)(b)
		b.settled()
		b.click(submitButton)
		b.until("the word", `document.querySelector('#toasts .toast')`)
	})
	at("key-edit-refused", func(b *browser) {
		d, _ := editingAKey(b, "support-bot")
		b.fill(url.Values{"ttl": {"180d"}})
		b.reviewPolicy(policyReview)
		// The longest lifetime is lowered elsewhere as the operator saves.
		longest := int64(100 * 24 * 3600)
		if _, err := d.svc.UpdateSettings(d.asOwner(b.t.Context()), admin.SettingsUpdate{MaxKeyLifetimeSeconds: &longest}); err != nil {
			b.t.Fatal(err)
		}
		b.settled()
		b.click(submitButton)
		b.until("why", `document.querySelector('.pane-body .refusal')`)
	})
	at("key-edit-revoked-elsewhere", func(b *browser) {
		d, id := editingAKey(b, "support-bot")
		b.liveUpdates()
		if _, err := d.svc.RevokeKey(d.asOwner(b.t.Context()), containRequest(id)); err != nil {
			b.t.Fatal(err)
		}
		b.until("the word", elsewhereShown+`.includes('revoked')`)
	})
	at("key-edit-unknown-setting", func(b *browser) {
		d := serveDashboard(b.t)
		ids := aKeyring(d)
		if err := d.db.Do(b.t.Context(), func(tx *store.Tx) error {
			k, err := tx.Key(ids["support-bot"])
			if err != nil {
				return err
			}
			k.PolicyJSON = `{"from_a_newer_kman":true,"rpm_limit":5}`
			_, err = tx.UpdateKey(k)
			return err
		}); err != nil {
			b.t.Fatal(err)
		}
		b.signIn(d)
		b.open(d, "/ui/keys/"+ids["support-bot"]+"/edit")
	})
}
