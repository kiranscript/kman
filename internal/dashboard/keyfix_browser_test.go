package dashboard

import (
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

func TestAFixLinkOpensTheFormAtItsFieldAndASuggestionIsAddedWithAClick(t *testing.T) {
	var id string
	b, d := signedInPage(t, "/ui/keys", func(d *live) {
		d.upstream("openai")
		id = d.key("web", "openai", `{}`).Key.ID
		d.from(id, "request", "45.33.7.7", 3, time.Hour)
		on := true
		if _, err := d.svc.UpdateSettings(d.asOwner(d.t.Context()), admin.SettingsUpdate{ExposeClientAddresses: &on}); err != nil {
			d.t.Fatal(err)
		}
	})
	b.open(d, "/ui/keys/"+id)
	b.settled()
	b.click(`.risk-fix[href$="/edit/daily_cap"]`)
	b.until("the cap's field", `location.pathname.endsWith('/edit/daily_cap') && document.activeElement.id === 'policy-daily_cap'`)
	// Loaded from its address, the form takes the focus there too.
	b.open(d, "/ui/keys/"+id+"/edit/cidrs")
	b.until("the networks", `document.activeElement.id === 'policy-cidrs'`)
	b.settled()
	b.click(`[data-add-network="45.33.7.0/24"]`)
	b.until("the network in the list", `document.querySelector('#policy-cidrs').value === '45.33.7.0/24'`)
	b.settled()
	b.click(`#policy-form button[type="submit"]`)
	b.until("the review", policyReview+` && document.querySelector('.edit-changes').textContent.includes('45.33.7.0/24')`)
}
