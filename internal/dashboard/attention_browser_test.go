package dashboard

import (
	"strconv"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// signedInPage opens path in a signed-in browser over an install that seed
// fills first.
func signedInPage(t *testing.T, path string, seed func(d *live)) (*browser, *live) {
	t.Helper()
	b := openBrowser(t)
	d := serveDashboard(t)
	seed(d)
	b.signIn(d)
	b.open(d, path)
	return b, d
}

const (
	attentionRows = `[...document.querySelectorAll('[data-live-list="attention"] > li')].filter((li) => getComputedStyle(li).visibility !== 'hidden').map((li) => li.dataset.row).join()`
	railCount     = `.app [data-count="attention"]`
)

func (b *browser) rows(want string) {
	b.t.Helper()
	b.until("the rows "+want, attentionRows+` === `+quoteJS(want))
}

// The list and the rail's count follow incidents as they open, escalate and
// resolve, and no row the operator may be pointing at moves unasked.
func TestNeedsAttentionFollowsIncidentsLive(t *testing.T) {
	var key string
	b, d := signedInPage(t, "/ui/", func(d *live) {
		d.upstream("openai")
		d.channel("ops", "high") // with none, a row says alerts are off
		key = d.key("api", "openai", safePolicy).Key.ID
		d.channel("ops", "") // with no channel, "Alerts are off" would stand beside all-clear
	})
	b.rows("all-clear")
	if got := b.text(railCount); got != "" {
		t.Errorf("the rail counts %q with nothing open", got)
	}

	// With no row to move, an incident appears at once.
	first := d.fire(key, "new_asn", store.SeverityMedium, time.Minute, newCountry("FR"))
	one := "incident-" + strconv.FormatInt(first.ID, 10)
	b.rows("group-incidents," + one)
	b.until("the count", `document.querySelector('`+railCount+`').textContent.trim() === '1'`)
	b.until("the summary", `document.querySelector('[data-live-region="attention-summary"]').textContent.includes('Start with the most severe incident')`)

	// An escalation changes the row where it is.
	row := `#row-attention-` + one + ` a`
	b.run(`document.querySelector('` + row + `').focus()`)
	place := b.place(row)
	d.fire(key, "new_country", store.SeverityHigh, time.Second, newCountry("FR"))
	b.until("the escalation", `document.querySelector('`+row+` .badge-severity').textContent.trim() === 'High' && document.querySelector('`+row+` .row-sub').textContent.includes('2 detections')`)
	if !eval[bool](b, `document.activeElement === document.querySelector('`+row+`')`) || b.place(row) != place {
		t.Error("the escalation moved the row or took the focus")
	}

	// Another key's incident that is more severe goes above: it waits to be asked for.
	var second int64
	other := d.key("worker", "openai", `{}`).Key.ID
	b.until("the key at risk", `!!document.querySelector('#row-attention-key-`+other+`')`)
	second = d.fire(other, "canary", store.SeverityCritical, 0, store.Evidence{}).ID
	b.until("the pill", `document.querySelector('[data-new-pill="attention"]:not([hidden])')?.textContent.trim() === '1 new'`)
	b.until("the count", `document.querySelector('`+railCount+`').textContent.trim() === '2'`)
	if b.place(row) != place {
		t.Error("a new incident above moved the row under the pointer")
	}
	b.click(`[data-new-pill="attention"]`)
	two := "incident-" + strconv.FormatInt(second, 10)
	b.rows("group-incidents," + two + "," + one)

	// Resolved incidents leave the open ones, and the count says so.
	d.resolve(first.ID, "confirmed")
	d.resolve(second, "false_positive")
	b.until("no count", `document.querySelector('`+railCount+`').textContent.trim() === ''`)
	b.until("how it ended", `document.querySelector('`+row+`').textContent.includes('Resolved: confirmed')`)
	b.until("the pill", `document.querySelector('[data-new-pill="attention"]:not([hidden])')`)
	b.click(`[data-new-pill="attention"]`)
	b.rows("all-clear,group-risk,key-" + other + ",group-resolved," + two + "," + one)
}
