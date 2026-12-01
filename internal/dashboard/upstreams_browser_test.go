package dashboard

import (
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// The wait for a first request ends by itself, wherever the pointer rests: it
// holds nothing to click until then. The lines for the app are not drawn again.
func TestTheWaitForAFirstRequestEndsUnderThePointer(t *testing.T) {
	var upstream, key string
	b, d := signedInPage(t, "/ui/upstreams", func(d *live) {
		upstream = d.upstream("openai").ID
		key = d.key("my-app", "openai", `{}`).Key.ID
	})
	b.open(d, "/ui/upstreams/new/"+upstream+"/"+key)
	const region = `[data-live-region="first-request"]`
	b.until("the wait", `document.querySelector('`+region+`')?.textContent.includes('Waiting for your app’s first request')`)
	b.liveUpdates()
	b.run(`window.lines = document.querySelector('.first-request .app-lines'); document.activeElement.blur()`)
	event := func(kind string, status int, code string) {
		d.events(store.EventRow{Time: time.Now(), Kind: kind, KeyID: key, Client: "my-sdk/4", Operation: "POST /v1/chat/completions", Status: status, BlockedCode: code})
	}
	b.point(region)
	b.until("the pointer on it", `document.querySelector('`+region+`').matches(':hover')`)
	event("blocked", 403, "path_not_allowed")
	b.until("the refusal", `document.querySelector('`+region+`').textContent.includes('Still waiting')`)
	b.point(region)
	event("request", 200, "")
	b.until("that it works", `/Working:\s+first request from\s+my-sdk\/4\s+at\s+\d/.test(document.querySelector('`+region+`').textContent)`)
	// The time is the operator's own, and the lines are those already there.
	b.until("the local time", `!!document.querySelector('`+region+` time[data-clocked]')`)
	b.until("the lines left alone", `window.lines === document.querySelector('.first-request .app-lines')`)
	b.until("nothing held back", `!document.querySelector('[data-pane-changed]:not([hidden])')`)
}
