package dashboard

// The alert channel pages: their parts in the gallery, and their states as
// pages, which the accessibility test reads and the screenshots show.

import (
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

func init() {
	two := func(d *live) {
		d.channel("ops", "")
		d.channel("on-call-pager", "critical")
	}
	atChannel := func(action string) func(b *browser) {
		return func(b *browser) {
			d := serveDashboard(b.t)
			rec := newReceiver(b.t)
			id := d.channelTo("ops", rec.url).ID
			b.signIn(d)
			b.open(d, channelPath(id, action))
		}
	}
	// filled types the form of a new channel and reviews it.
	filled := func(b *browser, name, kind string) {
		aPage(b, newChannelPath, func(*live) {})
		b.settled()
		b.do(chromedp.SendKeys(chromedp.CSS(`#channel-name`), name))
		b.do(chromedp.SetValue(chromedp.CSS(`#channel-kind`), kind))
		b.click(`.key-form button[type=submit]`)
		b.until("the review", `document.querySelector('#channel-url')`)
		b.settled()
	}
	at("alerts-off", func(b *browser) { aPage(b, alertsPath, func(*live) {}) })
	at("alerts", func(b *browser) { aPage(b, alertsPath, two) })
	at("alert-channel-new", func(b *browser) { aPage(b, newChannelPath, func(*live) {}) })
	at("alert-channel-problem", func(b *browser) {
		aPage(b, newChannelPath, func(*live) {})
		b.settled()
		b.click(`.key-form button[type=submit]`)
		b.until("what is wrong", `document.querySelector('[data-form-problem]')`)
	})
	at("alert-channel-review", func(b *browser) { filled(b, "ops", "slack") })
	at("alert-channel-signing-secret", func(b *browser) {
		filled(b, "pager", "webhook")
		b.do(chromedp.SendKeys(chromedp.CSS(`#channel-url`), "https://hooks.example.com/incoming"))
		b.click(submitButton)
		b.until("the signing secret", secretShown)
	})
	at("alert-channel-confirm-test", atChannel(testAction))
	at("alert-channel-confirm-remove", atChannel(removeAction))

	made := []channel{
		{ID: "ch_gallery00001", Name: "ops", Kind: "slack", Host: "hooks.slack.com", MinSeverity: "medium", LifecycleAlerts: true, CreatedAt: time.Now()},
		{ID: "ch_gallery00002", Name: "pager", Kind: "webhook", Host: "alerts.example.com", MinSeverity: "critical", Pending: 2, Failed: 1,
			LastError: "the channel answered 503 Service Unavailable"},
	}
	exhibitOf("Alert channels",
		part("two, one of them failing", channelList(made)),
		part("none", channelList(nil)),
		part("nobody was told", nobodyTold(false)),
	)
}

func TestTheGalleryShowsTheAlertChannelParts(t *testing.T) {
	page, err := galleryText(shellForGate(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, mark := range []string{`class="channel"`, `class="channel-error"`, "nobody-told"} {
		if !strings.Contains(page, mark) {
			t.Errorf("no %q in the gallery", mark)
		}
	}
}
