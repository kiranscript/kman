package dashboard

import (
	"encoding/json"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/store"
)

// moreOfCanaries gives the install what only the pages of canaries and known
// sources show: a canary used by a hostile caller, with hostile tags and a
// hostile ignore list, and a known source of the hostile key's own.
func moreOfCanaries(b *browser, h hostileInstall) {
	if err := h.d.db.Do(b.t.Context(), func(tx *store.Tx) error {
		if _, _, err := tx.RecordCanaryUse(h.canary, time.Now(), store.CanaryUse{Country: payload(hostileCountry), ASN: 64500,
			ASOrg: payload(hostileASOrg), Client: payload(hostileClient)}); err != nil {
			return err
		}
		ignore, err := json.Marshal([]string{payload(hostileNetwork)})
		if err != nil {
			return err
		}
		if _, err := tx.UpdateCanary(h.canary, payload(hostilePlanted), string(ignore)); err != nil {
			return err
		}
		k, err := tx.Key(h.canary)
		if err != nil {
			return err
		}
		tags, err := json.Marshal([]string{payload(hostileKeyTag)})
		if err != nil {
			return err
		}
		k.TagsJSON = string(tags)
		if _, err := tx.UpdateKey(k); err != nil {
			return err
		}
		_, err = tx.CreateKnownSource(store.KnownSource{Scope: h.key, Kind: store.SourceCIDR, Value: payload(hostileNetwork), Label: payload(hostileSourceName),
			CreatedBy: payload(hostileActor), CreatedAt: time.Now()})
		return err
	}); err != nil {
		b.t.Fatal(err)
	}
}

func init() {
	canary := func(below string) func(h hostileInstall) string {
		return func(h hostileInstall) string { return keyPath(h.canary) + below }
	}
	// seeded adds what these pages show, and opens the page again.
	seeded := func(path func(h hostileInstall) string, then func(b *browser, h hostileInstall)) func(*browser, hostileInstall) {
		return func(b *browser, h hostileInstall) {
			moreOfCanaries(b, h)
			b.open(h.d, path(h))
			if then != nil {
				then(b, h)
			}
		}
	}
	canaries := func(hostileInstall) string { return canariesPath }
	sources := func(hostileInstall) string { return sourcesPath }
	// The first known source is the one for every key that all pages start with.
	removing := func(hostileInstall) string { return sourcePath(1) }
	adding := func(hostileInstall) string { return newSourcePath }
	pressing := func(until string) func(*browser, hostileInstall) {
		return func(b *browser, _ hostileInstall) {
			b.settled()
			b.click(submitButton)
			b.until("what follows", until)
		}
	}
	fired := []hostileField{hostileCanaryName, hostilePlanted, hostileClient, hostileASOrg, hostileCountry}
	hostilePages = append(hostilePages,
		hostilePage{name: "canaries", path: canaries, shows: fired, reach: seeded(canaries, nil)},
		hostilePage{name: "canary key, used", path: canary(""), shows: append([]hostileField{hostileKeyTag, hostileNetwork}, fired...),
			reach: seeded(canary(""), nil)},
		hostilePage{name: "canary, confirming to arm it again", path: canary("/reset"), shows: []hostileField{hostileCanaryName},
			reach: seeded(canary("/reset"), nil)},
		hostilePage{name: "canary, armed again", path: canary("/reset"), also: func(h hostileInstall) []string { return []string{keyPath(h.canary)} },
			shows: []hostileField{hostileCanaryName, hostilePlanted},
			reach: seeded(canary("/reset"), pressing(`!!document.querySelector('#toasts .toast')`))},
		hostilePage{name: "canary, confirming to revoke it", path: canary("/revoke"), shows: []hostileField{hostileCanaryName},
			reach: seeded(canary("/revoke"), nil)},
		hostilePage{name: "known sources", path: sources,
			shows: []hostileField{hostileSourceName, hostileSource, hostileNetwork, hostileActor, hostileKeyName}, reach: seeded(sources, nil)},
		hostilePage{name: "known source, confirming its removal", path: removing, shows: []hostileField{hostileSourceName, hostileSource}},
		hostilePage{name: "known source, removed", path: removing, also: func(hostileInstall) []string { return []string{sourcesPath} },
			shows: []hostileField{hostileSourceName},
			reach: seeded(removing, pressing(`!!document.querySelector('#toasts .toast')`))},
		hostilePage{name: "new known source, for a key", path: adding, shows: []hostileField{hostileKeyName},
			reach: func(b *browser, h hostileInstall) {
				b.settled()
				b.run(`const k = document.querySelector('#source-kind'); k.value = 'country'; document.querySelector('#source-key').value = ` + quoteJS(h.key))
				b.do(chromedp.SendKeys(chromedp.CSS(`#source-value`), "DE"), chromedp.SendKeys(chromedp.CSS(`#source-label`), "Office"))
				b.click(`.key-form button[type="submit"]`)
				b.confirming()
			}},
	)
}

// With no name a canary is called by where it was planted, so that text heads
// rows and pages it did not head before (#215). A label is the start of it, and
// the whole of it is read where the place itself is shown.
func init() {
	attention := func(hostileInstall) string { return "/ui/" }
	incident := func(h hostileInstall) string { return incidentPath(h.canaryIncident) }
	feed := func(hostileInstall) string { return "/ui/feed" }
	itsPage := func(h hostileInstall) string { return keyPath(h.canary) }
	revoking := func(h hostileInstall) string { return keyPath(h.canary) + "/revoke" }
	unnamed := func(path func(h hostileInstall) string) func(*browser, hostileInstall) {
		return func(b *browser, h hostileInstall) {
			if err := h.d.db.Do(b.t.Context(), func(tx *store.Tx) error {
				k, err := tx.Key(h.canary)
				if err != nil {
					return err
				}
				k.Name = ""
				if _, err := tx.UpdateKey(k); err != nil {
					return err
				}
				return tx.AddEvents([]store.EventRow{{Time: time.Now(), Kind: "blocked", KeyID: h.canary, Status: 401, BlockedCode: "invalid_key"}})
			}); err != nil {
				b.t.Fatal(err)
			}
			b.open(h.d, path(h))
		}
	}
	planted := []hostileField{hostilePlanted}
	hostilePages = append(hostilePages,
		hostilePage{name: "needs attention, a canary with no name", path: attention, reach: unnamed(attention)},
		hostilePage{name: "incident, a canary with no name", path: incident, shows: planted, reach: unnamed(incident)},
		hostilePage{name: "live feed, a canary with no name", path: feed, reach: unnamed(feed)},
		hostilePage{name: "canary key with no name", path: itsPage, shows: planted, reach: unnamed(itsPage)},
		hostilePage{name: "canary with no name, confirming to revoke it", path: revoking, reach: unnamed(revoking)},
	)
}
