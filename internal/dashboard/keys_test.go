package dashboard

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// rowsOf are a list's rows, in order, as "id: what it reads".
func rowsOf(page, list string) (ids []string, read map[string]string) {
	_, rest, _ := strings.Cut(page, `data-live-list="`+list+`"`)
	_, rest, _ = strings.Cut(rest, ">")
	rest, _, _ = strings.Cut(rest, "</ul>")
	read = map[string]string{}
	for _, item := range strings.Split(rest, `<li class="row-item`)[1:] {
		_, id, _ := strings.Cut(item, `data-row="`)
		id, _, _ = strings.Cut(id, `"`)
		ids = append(ids, id)
		read[id] = readable(`<li class="row-item` + item)
	}
	return ids, read
}

// seen records a request a key made from a place.
func (d *live) seen(keyID, country, client string, ago time.Duration) {
	d.t.Helper()
	d.events(store.EventRow{Time: time.Now().Add(-ago), Kind: "request", KeyID: keyID, Country: country, ASN: 64500, ASOrg: "Example Net",
		Client: client, Operation: "POST /v1/chat/completions", Status: 200})
}

func (d *live) events(rows ...store.EventRow) {
	d.t.Helper()
	if err := d.db.Do(d.t.Context(), func(tx *store.Tx) error { return tx.AddEvents(rows) }); err != nil {
		d.t.Fatal(err)
	}
}

// expire moves a key's expiry, as time passing does.
func (d *live) expire(keyID string, at time.Time) {
	d.t.Helper()
	if err := d.db.Do(d.t.Context(), func(tx *store.Tx) error {
		k, err := tx.Key(keyID)
		if err != nil {
			return err
		}
		k.ExpiresAt = at
		_, err = tx.UpdateKey(k)
		return err
	}); err != nil {
		d.t.Fatal(err)
	}
}

func TestTheKeyListSaysHowEachKeyStandsAndWhereItWasLastUsed(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	hit := d.key("payments", "openai", safePolicy)
	open := d.key("notebook", "openai", `{}`)
	web := d.key("web", "openai", safePolicy)
	api := d.key("api", "openai", safePolicy)
	off := d.key("batch", "openai", safePolicy)
	gone := d.key("old-bot", "openai", safePolicy)
	past := d.key("demo", "openai", safePolicy)
	d.canary("decoy", "a wiki page") // listed with the canaries, not here
	d.seen(web.Key.ID, "DE", "openai-python/1", 5*time.Minute)
	d.fire(hit.Key.ID, "new_country", store.SeverityHigh, time.Minute, newCountry("FR"))
	ctx := d.asOwner(t.Context())
	if _, err := d.svc.DisableKey(ctx, containRequest(off.Key.ID)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.svc.RevokeKey(ctx, containRequest(gone.Key.ID)); err != nil {
		t.Fatal(err)
	}
	d.expire(past.Key.ID, time.Now().Add(-time.Hour))

	page := d.operator().get("/ui/keys")
	if page.status != 200 {
		t.Fatalf("Keys: %d", page.status)
	}
	ids, read := rowsOf(page.body, "keys")
	// An open incident first, then the keys at risk, then the rest by name, and
	// the keys that cannot be used last.
	want := []string{hit.Key.ID, open.Key.ID, api.Key.ID, web.Key.ID, off.Key.ID, past.Key.ID, gone.Key.ID}
	if !slices.Equal(ids, want) {
		t.Fatalf("rows %v, want %v: %v", ids, want, read)
	}
	for id, words := range map[string][]string{
		hit.Key.ID:  {"payments", "openai", "High", "Active", "never used"},
		open.Key.ID: {"notebook", "Active", "Open to any address +1"},
		web.Key.ID:  {"web", "openai · last from DE · openai-python/1", "5 min ago", "Active"},
		off.Key.ID:  {"batch", "Disabled"},
		past.Key.ID: {"demo", "Expired"},
		gone.Key.ID: {"old-bot", "Revoked"},
	} {
		for _, w := range words {
			if !strings.Contains(read[id], w) {
				t.Errorf("the row of %s reads %q, without %q", id, read[id], w)
			}
		}
	}
	if strings.Contains(read[web.Key.ID], "At risk") || strings.Contains(read[off.Key.ID], "At risk") {
		t.Error("a key not at risk says it is")
	}
	for _, id := range want {
		if !strings.Contains(page.body, `href="/ui/keys/`+id+`"`) {
			t.Errorf("no link to key %s", id)
		}
	}
	checkReads(t, paneOf(page.body), "Keys", "Active keys 4", "At risk 1", "With an open incident 1")
	if !strings.Contains(page.body, `href="/ui/keys/new"`) {
		t.Error("no way to create a key")
	}
}

func TestAnInstallWithoutKeysSaysHowToMakeOne(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	// With nothing to forward to, a key has nowhere to go.
	page := o.get("/ui/keys").body
	checkReads(t, page, "No keys yet")
	checkReads(t, paneOf(page), "Connect a provider first", "kman upstream add openai --preset openai")
	if !strings.Contains(paneOf(page), `href="/ui/upstreams"`) {
		t.Error("no way to the upstreams")
	}
	d.upstream("openai")
	pane := paneOf(o.get("/ui/keys").body)
	checkReads(t, pane, "Create your first key", "kman key create")
	if !strings.Contains(pane, `href="/ui/keys/new"`) {
		t.Error("no way to create a key")
	}
}
