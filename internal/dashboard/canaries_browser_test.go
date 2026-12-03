package dashboard

// Canaries and known sources worked in a browser, from the key list.

import (
	"fmt"
	"strings"
	"testing"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

const (
	canaryTexts = `document.querySelector('[data-live-region="canaries"]')?.innerText.replace(/\s+/g, ' ') ?? ''`
	sourceRows  = `document.querySelector('[data-live-region="known-sources"]')?.innerText.replace(/\s+/g, ' ') ?? ''`
)

// follow clicks a link of the pane or the list and waits for the address it
// leads to.
func (b *browser) follow(selector, path string) {
	b.t.Helper()
	b.settled()
	b.click(selector)
	b.until("the page "+path, `location.pathname === `+quoteJS(path))
}

// types types into the field of a form, once the pane has settled.
func (b *browser) types(selector, text string) {
	b.t.Helper()
	b.settled()
	b.do(chromedp.SendKeys(chromedp.CSS(selector), text))
}

func TestACanaryIsPlantedFromTheKeyList(t *testing.T) {
	b, d := signedInPage(t, "/ui/keys", func(*live) {})
	b.follow(`.keys-more a[href="`+canariesPath+`"]`, canariesPath)
	b.follow(`.pane-head a[href="`+newCanaryPath+`"]`, newCanaryPath)
	b.types(`#canary-planted`, "the deploy repo's .env")
	b.types(`#canary-name`, "deploy-env")
	b.click(`.more-options > summary`)
	b.types(`#canary-var`, "ANTHROPIC_API_KEY")
	b.click(`.key-form button[type="submit"]`)
	b.confirming()
	b.settled()
	b.click(submitButton)
	b.until("the lines to plant", secretShown)
	lines := b.text(`#modal [data-copy-source]`)
	secret := madeSecret.FindString(lines)
	if secret == "" || !strings.Contains(lines, "ANTHROPIC_API_KEY=") || !strings.Contains(lines, "ANTHROPIC_BASE_URL=") {
		t.Fatalf("the lines %q", lines)
	}
	b.click(`[data-secret-done]`)
	b.until("the secret to go", `!document.querySelector('#modal dialog') && !document.documentElement.outerHTML.includes(`+quoteJS(secret)+`)`)
	list := d.canaries()
	if len(list) != 1 || list[0].Planted != "the deploy repo's .env" {
		t.Fatalf("made %+v", list)
	}
	b.until("the canary's page", `location.pathname === `+quoteJS(keyPath(list[0].ID))+` && document.querySelector('.pane').textContent.includes('Armed: its next use')`)
}

func TestTheCanaryPagesFollowAUseAndArmItAgain(t *testing.T) {
	var id string
	b, d := signedInPage(t, canariesPath, func(d *live) { id = d.canary("decoy", "a wiki page").Canary.ID })
	b.until("it to be armed", `(`+canaryTexts+`).includes('decoy Armed')`)
	d.useCanary(id, store.Evidence{Country: "NL", Client: "curl/8"})
	b.until("the use", `(`+canaryTexts+`).includes('decoy Fired') && (`+canaryTexts+`).includes('NL · curl/8')`)
	b.follow(`.canary-list a[href="`+keyPath(id)+`"]`, keyPath(id))
	b.settled()
	b.click(`.key-head a[href="` + keyPath(id) + `/reset"]`)
	b.confirming()
	b.settled()
	b.click(submitButton)
	b.until("it to be armed", `document.querySelector('[data-live-region="key-head"]').textContent.includes('Armed: its next use')`)
	if got := d.canaryState(id); got != "armed" {
		t.Errorf("state %s", got)
	}
	b.until("its row", `!document.querySelector('.canary-list')`)
}

func TestKnownSourcesAreAddedAndRemovedFromTheKeyList(t *testing.T) {
	b, d := signedInPage(t, "/ui/keys", func(*live) {})
	b.follow(`.keys-more a[href="`+sourcesPath+`"]`, sourcesPath)
	b.follow(`.pane-head a[href="`+newSourcePath+`"]`, newSourcePath)
	b.settled()
	b.choose(`#source-kind`, "country")
	b.types(`#source-value`, "DE")
	b.types(`#source-label`, "Berlin office")
	b.click(`.key-form button[type="submit"]`)
	b.confirming()
	b.settled()
	b.click(submitButton)
	b.until("it to be listed", `location.pathname === `+quoteJS(sourcesPath)+` && (`+sourceRows+`).includes('Berlin office')`)
	b.liveUpdates()
	// One added from a terminal arrives by itself.
	b.run(`document.activeElement.blur()`)
	later := d.known("client", "curl/8", "Health check", "")
	b.until("the other", `(`+sourceRows+`).includes('Health check') || !!document.querySelector('[data-pane-changed]:not([hidden])')`)
	list, err := d.svc.ListKnownSources(d.asOwner(t.Context()), admin.KnownSourceQuery{})
	if err != nil || len(list.KnownSources) != 2 {
		t.Fatal(list, err)
	}
	b.open(d, sourcesPath)
	b.follow(`.source-list a[href="`+sourcePath(later.ID)+`"]`, sourcePath(later.ID))
	b.confirming()
	b.settled()
	b.click(submitButton)
	b.until("it to go", `location.pathname === `+quoteJS(sourcesPath)+` && !(`+sourceRows+`).includes('Health check')`)
	if got := d.knownSources(); len(got) != 1 {
		t.Errorf("left %v", got)
	}
}

// A canary's page that says it fired never says it was not used (#180): what it
// recorded follows the use with it, even with the pointer on it, and shows the
// use whether the page was changed by itself or by asking.
func TestACanarysPageNeverSaysFiredWithNoUseCounted(t *testing.T) {
	const recorded = `document.querySelector('[data-live-region="key-recorded"]').innerText.replace(/\s+/g, ' ')`
	for _, c := range []struct{ name, pointer string }{
		{"left alone", ""},
		{"pointer on what it recorded", `[data-live-region="key-recorded"] .settings`},
		{"pointer on the buttons, then asking to see it", `[data-live-region="key-head"] .actions a`},
	} {
		for _, link := range []bool{false, true} {
			t.Run(c.name+fmt.Sprint(" arrived by a link: ", link), func(t *testing.T) {
				var id string
				b, d := signedInPage(t, "/ui/", func(d *live) { id = d.canary("decoy", "a wiki page").Canary.ID })
				if link {
					b.open(d, canariesPath)
					b.follow(`.canary-list a[href="`+keyPath(id)+`"]`, keyPath(id))
				} else {
					b.open(d, keyPath(id))
				}
				b.until("it to be armed", `document.querySelector('[data-live-region="key-head"]').textContent.includes('Armed')`)
				b.liveUpdates()
				if c.pointer != "" {
					b.point(c.pointer)
				}
				d.useCanary(id, store.Evidence{Country: "NL", Client: "python-requests/2"})
				b.until("what it recorded", `(`+recorded+`).includes('Uses counted 1') && (`+recorded+`).includes('NL · python-requests/2') && !(`+recorded+`).includes('Never')`)
				b.until("it to be fired", `document.querySelector('[data-live-region="key-head"]').textContent.includes('Fired') || !!document.querySelector('[data-pane-changed]:not([hidden])')`)
				if eval[bool](b, `!!document.querySelector('[data-pane-changed]:not([hidden])')`) {
					b.click(`[data-pane-changed]`)
				}
				b.until("it to be fired", `document.querySelector('[data-live-region="key-head"]').textContent.includes('Fired')`)
				b.until("what it recorded", `(`+recorded+`).includes('Uses counted 1') && (`+recorded+`).includes('NL · python-requests/2')`)
			})
		}
	}
}
