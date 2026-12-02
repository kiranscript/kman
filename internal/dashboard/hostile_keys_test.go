package dashboard

import (
	"encoding/json"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// moreOfAKey gives the hostile key what only its page shows: a country and a
// policy of payloads, and a rotation made under a hostile name.
func moreOfAKey(b *browser, h hostileInstall) {
	t := b.t
	if err := h.d.db.Do(t.Context(), func(tx *store.Tx) error {
		if err := tx.AddEvents([]store.EventRow{{Time: time.Now(), Kind: "blocked", KeyID: h.key, ClientIP: "198.51.100.9", Country: payload(hostileCountry),
			Client: payload(hostileClient), Operation: "GET /v1/models", Status: 403, BlockedCode: "key_disabled"}}); err != nil {
			return err
		}
		k, err := tx.Key(h.key)
		if err != nil {
			return err
		}
		policy, err := json.Marshal(map[string]any{"allowed_models": []string{payload(hostileModel)}, "allowed_cidrs": []string{payload(hostileNetwork)}})
		if err != nil {
			return err
		}
		k.PolicyJSON = string(policy)
		if _, err := tx.UpdateKey(k); err != nil {
			return err
		}
		_, err = tx.AppendAudit(store.AuditEntry{TS: time.Now(), Actor: payload(hostileActor), Action: "key.rotate", TargetKind: "key", TargetID: h.key,
			AfterJSON: `{"grace_seconds":0}`})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	b.open(h.d, "/ui/keys/"+h.key)
}

func init() {
	key := func(below string) func(h hostileInstall) string {
		return func(h hostileInstall) string { return "/ui/keys/" + h.key + below }
	}
	plain := func(h hostileInstall) []string { return []string{"/ui/keys/" + h.key} }
	confirming := func(action string, shows ...hostileField) hostilePage {
		return hostilePage{name: "key, confirming " + action, path: key("/" + action), shows: shows}
	}
	// pressing confirms what is open, and leaves what it shows.
	pressing := func(b *browser, until string) {
		b.settled()
		b.click(submitButton)
		b.until("what follows", until)
	}
	hostilePages = append(hostilePages,
		hostilePage{name: "keys", path: func(hostileInstall) string { return "/ui/keys" },
			shows: []hostileField{hostileKeyName, hostileUpstream, hostileClient},
			reach: func(b *browser, _ hostileInstall) {
				// The search reads the names too.
				b.do(chromedp.SendKeys(chromedp.CSS(`[data-filter-search]`), "evil"))
				b.until("the count", `document.querySelector('[data-filter-count]').textContent !== ''`)
			}},
		hostilePage{name: "key", path: key(""),
			shows: []hostileField{hostileKeyName, hostileKeyNote, hostileKeyTag, hostileUpstream, hostileCredential, hostileClient, hostileASOrg, hostileCountry,
				hostileModel, hostileNetwork, hostileSourceName, hostileSource, hostileActor, hostileRule},
			reach: moreOfAKey},
		hostilePage{name: "key, with client addresses", path: key(""), shows: []hostileField{hostileClient, hostileASOrg}},
		confirming("disable", hostileKeyName),
		confirming("rotate", hostileKeyName),
		confirming("revoke", hostileKeyName),
		hostilePage{name: "key, disabled and enabled again", path: key("/disable"), also: func(h hostileInstall) []string { return []string{"/ui/keys/" + h.key, "/ui/keys/" + h.key + "/enable"} },
			shows: []hostileField{hostileKeyName},
			reach: func(b *browser, h hostileInstall) {
				pressing(b, `!!document.querySelector('.pane-body a[href$="/enable"]')`)
				b.settled()
				b.click(`.pane-body a[href$="/enable"]`)
				b.until("its confirmation", `!!document.querySelector('.pane-body [data-confirm]')`)
			}},
		hostilePage{name: "key, a rotated key’s secret", path: key("/rotate"), also: plain,
			shows: []hostileField{hostileKeyName, hostileKeyNote, hostileKeyTag, hostileClient},
			reach: func(b *browser, _ hostileInstall) { pressing(b, secretShown) }},
		hostilePage{name: "canary key", path: func(h hostileInstall) string { return "/ui/keys/" + h.canary },
			shows: []hostileField{hostileCanaryName, hostilePlanted}},
		hostilePage{name: "new key, reviewed and created", path: func(hostileInstall) string { return newKeyPath },
			also: func(h hostileInstall) []string {
				list, err := h.d.svc.ListKeys(h.d.asOwner(h.d.t.Context()), admin.KeyQuery{Name: "made-here"})
				if err != nil || len(list.Keys) != 1 {
					h.d.t.Fatal("no key was made", err)
				}
				return []string{"/ui/keys/" + list.Keys[0].ID}
			},
			shows: []hostileField{hostileUpstream},
			reach: func(b *browser, _ hostileInstall) {
				b.settled()
				b.run(`document.querySelector('#new-key-name').value = 'made-here'; const s = document.querySelector('#new-key-credential'); s.selectedIndex = s.options.length - 1`)
				b.click(`.key-form button[type="submit"]`)
				b.confirming()
				pressing(b, secretShown)
			}},
		hostilePage{name: "no such key", path: func(hostileInstall) string { return "/ui/keys/nokey123" }},
	)
}
