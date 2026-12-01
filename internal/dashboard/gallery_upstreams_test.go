package dashboard

// The upstream pages: their parts in the gallery, and their states as pages,
// which the accessibility test reads and the screenshots show.

import (
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// someProviders is an install with an upstream in every stage.
func someProviders(d *live) (ids map[string]string) {
	ids = map[string]string{}
	ctx := d.asOwner(d.t.Context())
	openai := d.upstream("openai")
	ids["openai"], ids["credential"] = openai.ID, openai.Credentials[0].ID
	d.credential("openai-eu", "openai")
	key := func(name, credential string) admin.CreatedKey {
		k, err := d.svc.CreateKey(ctx, admin.CreateKeyRequest{Name: name, Upstream: "openai", Credential: credential, Policy: []byte(safePolicy)})
		if err != nil {
			d.t.Fatal(err)
		}
		return k
	}
	web := key("web-chat-prod", "openai-prod")
	note, tags := "The chat app’s servers, owned by Sam", []string{"team:web", "prod"}
	if _, err := d.svc.UpdateKey(ctx, admin.KeyUpdate{ID: web.Key.ID, Note: &note, Tags: &tags}); err != nil {
		d.t.Fatal(err)
	}
	d.called(web.Key.ID, "openai-python/1", 4*time.Minute)
	off := key("old-importer", "openai-prod")
	if _, err := d.svc.DisableKey(ctx, containRequest(off.Key.ID)); err != nil {
		d.t.Fatal(err)
	}
	key("eu-reports", "openai-eu")
	spare := d.upstream("anthropic")
	ids["anthropic"], ids["spare-credential"] = spare.ID, spare.Credentials[0].ID
	bare, err := d.svc.AddUpstream(ctx, admin.AddUpstreamRequest{Preset: "groq"})
	if err != nil {
		d.t.Fatal(err)
	}
	ids["groq"] = bare.ID
	return ids
}

// waiting is an install connected as far as its first key, whose request is
// waited for, with what seed adds.
func waiting(b *browser, seed func(d *live, key string)) {
	d := serveDashboard(b.t)
	u := d.upstream("openai")
	k := d.key("my-app", "openai", `{}`)
	if seed != nil {
		seed(d, k.Key.ID)
	}
	b.signIn(d)
	b.open(d, newUpstreamPath+"/"+u.ID+"/"+k.Key.ID)
}

func init() {
	// pageAt opens a page of an install with some providers.
	pageAt := func(path func(ids map[string]string) string) func(b *browser) {
		return func(b *browser) {
			d := serveDashboard(b.t)
			ids := someProviders(d)
			b.signIn(d)
			b.open(d, path(ids))
		}
	}
	fixed := func(path string) func(b *browser) {
		return pageAt(func(map[string]string) string { return path })
	}
	at("first-run", func(b *browser) { aPage(b, "/ui/", func(*live) {}) })
	at("upstreams", fixed(upstreamsPath))
	at("upstreams-empty", func(b *browser) { aPage(b, upstreamsPath, func(*live) {}) })
	at("upstream", fixed("/ui/upstreams/openai"))
	at("upstream-no-key", fixed("/ui/upstreams/anthropic"))
	at("upstream-no-credential", fixed("/ui/upstreams/groq"))
	at("upstream-missing", fixed("/ui/upstreams/nothing"))
	at("upstream-credential-missing", fixed("/ui/upstreams/openai/compromise/cr_nothing"))
	compromising := pageAt(func(ids map[string]string) string { return "/ui/upstreams/openai/compromise/" + ids["credential"] })
	at("upstream-confirm-compromise", compromising)
	at("upstream-confirm-compromise-no-keys", pageAt(func(ids map[string]string) string {
		return "/ui/upstreams/anthropic/compromise/" + ids["spare-credential"]
	}))
	// answer types the new key and the name, and confirms.
	answer := func(b *browser, secret, name string) {
		b.settled()
		b.do(chromedp.SendKeys(chromedp.CSS(`#compromise-secret`), secret), chromedp.SendKeys(chromedp.CSS(`#compromise-name`), name))
		b.click(submitButton)
	}
	at("upstream-compromise-invalid", func(b *browser) {
		compromising(b)
		answer(b, " ", "openai-prod")
		b.until("what is wrong", `document.querySelector('.field-error')`)
	})
	compromised := func(b *browser) {
		compromising(b)
		answer(b, "sk-the-new-key-0123456789abcdefghijWXYZ", "openai-prod")
		b.until("the secrets", secretShown)
	}
	at("upstream-compromise-secrets", compromised)
	at("upstream-compromised", func(b *browser) {
		compromised(b)
		b.click(`[data-secret-done]`)
		b.until("the secrets to go", `!document.querySelector('#modal dialog')`)
	})

	at("new-upstream", fixed(newUpstreamPath))
	// filling fills the first step as an operator does.
	filling := func(b *browser, preset string, typed url.Values) {
		fixed(newUpstreamPath)(b)
		b.settled()
		b.choose(`#upstream-preset`, preset)
		for name := range typed {
			b.run(`document.querySelector('.key-form [name="` + name + `"]').value = ` + quoteJS(typed.Get(name)))
		}
	}
	custom := url.Values{"name": {"local-llm"}, "base_url": {"http://127.0.0.1:11434/v1"}, "paths": {"POST /v1/chat/completions\nGET /v1/models"}}
	at("new-upstream-custom", func(b *browser) { filling(b, customProvider, custom) })
	at("new-upstream-invalid", func(b *browser) {
		filling(b, customProvider, url.Values{"name": {"openai"}, "base_url": {"api.example.com"}})
		b.click(`.key-form button[type="submit"]`)
		b.until("what is wrong", `document.querySelector('.field-error')`)
	})
	reviewing := func(b *browser, preset string, typed url.Values) {
		filling(b, preset, typed)
		b.click(`.key-form button[type="submit"]`)
		b.confirming()
	}
	at("new-upstream-review", func(b *browser) { reviewing(b, "gemini", url.Values{}) })
	at("new-upstream-review-custom", func(b *browser) { reviewing(b, customProvider, custom) })

	credentialStep := pageAt(func(ids map[string]string) string { return newUpstreamPath + "/" + ids["groq"] })
	at("setup-credential", credentialStep)
	at("setup-credential-invalid", func(b *browser) {
		credentialStep(b)
		b.settled()
		b.click(submitButton)
		b.until("what is wrong", `document.querySelector('.field-error')`)
	})
	at("setup-credential-saved", func(b *browser) {
		credentialStep(b)
		b.settled()
		b.do(chromedp.SendKeys(chromedp.CSS(`#credential-secret`), "gsk-typed-0123456789abcdefghijklmnop"))
		b.click(submitButton)
		b.until("the third step", `!!document.querySelector('#new-key-name')`)
	})
	keyStep := pageAt(func(ids map[string]string) string { return newUpstreamPath + "/" + ids["anthropic"] })
	at("setup-key", keyStep)
	reviewingKey := func(b *browser) {
		keyStep(b)
		b.settled()
		b.do(chromedp.SendKeys(chromedp.CSS(`#new-key-name`), "my-app"))
		b.click(`.key-form button[type="submit"]`)
		b.confirming()
	}
	at("setup-key-review", reviewingKey)
	made := func(b *browser) {
		reviewingKey(b)
		b.settled()
		b.click(submitButton)
		b.until("the secret", secretShown)
	}
	at("setup-key-secret", made)
	at("setup-waiting-after-the-secret", func(b *browser) {
		made(b)
		b.click(`[data-secret-done]`)
		b.until("the secret to go", `!document.querySelector('#modal dialog')`)
	})

	// seen records one request of the waited-for key.
	seen := func(kind, client string, status int, code string) func(d *live, key string) {
		return func(d *live, key string) {
			d.events(store.EventRow{Time: time.Now().Add(-5 * time.Second), Kind: kind, KeyID: key, Client: client,
				Operation: "POST /v1/chat/completions", Status: status, BlockedCode: code})
		}
	}
	at("setup-waiting", func(b *browser) { waiting(b, nil) })
	at("setup-refused-request", func(b *browser) { waiting(b, seen("blocked", "openai-python/1", 403, "path_not_allowed")) })
	at("setup-provider-error", func(b *browser) { waiting(b, seen("request", "openai-python/1", 401, "")) })
	at("setup-working", func(b *browser) { waiting(b, seen("request", "openai-python/1", 200, "")) })

	// The parts on their own.
	someRules := []string{"GET /v1/things", "* /v2/**"}
	now := time.Now()
	replaced := now.Add(-time.Hour)
	sample := func(change func(p *upstreamPage)) *upstreamPage {
		p := &upstreamPage{now: now, preset: "OpenAI", connected: connected{
			upstream: admin.Upstream{ID: "up_gallery", Name: "gallery-openai", Preset: "openai", Profile: "openai", Host: "api.openai.com", Port: 443, TLS: true, SDKBasePath: "/v1",
				BaseURL: "http://127.0.0.1:8080/v1", Paths: someRules, Auth: admin.Auth{Style: "header", Header: "Authorization: Bearer {key}"}, UpdateAvailable: true,
				Credentials: []admin.Credential{{ID: "cr_g1", Name: "gallery-credential", Last4: "wxyz", CreatedAt: now.Add(-48 * time.Hour), RotatedAt: &replaced},
					{ID: "cr_g2", Name: "gallery-short", CreatedAt: now.Add(-time.Hour)}}},
			keys: []admin.Key{{ID: "g1", Name: "gallery-app", CredentialID: "cr_g1", Status: admin.KeyActive, LastSeen: &admin.KeyLastSeen{At: now}}}}}
		if change != nil {
			change(p)
		}
		return p
	}
	setup := func(first firstRequest) *setupPage {
		p := sample(nil)
		return &setupPage{upstream: &p.connected, key: &p.keys[0], first: first, problems: map[string]string{}}
	}
	event := func(status int, code string) *admin.Event {
		return &admin.Event{Time: now, Client: "curl/8", Operation: "GET /v1/things", Status: status, RefusalCode: code}
	}
	exhibitOf("Upstreams",
		part("the welcome", welcome()),
		part("rows", listPanel(listView{id: "gallery-upstreams", title: "Upstreams, as listed", rows: providers{all: []connected{
			sample(nil).connected,
			{upstream: admin.Upstream{ID: "up_g2", Name: "gallery-bare", Host: "127.0.0.1", Port: 9999}},
		}}.rows()}, "")),
		part("credentials and their keys", upstreamCredentials(sample(nil))),
		part("how requests reach it, with a newer preset and no TLS", upstreamSettings(sample(func(p *upstreamPage) { p.upstream.TLS = false }))),
	)
	exhibitOf("Connecting a provider",
		part("the first step, with a field to correct", upstreamFields(&setupPage{form: upstreamForm{preset: customProvider, name: "gallery new"},
			problems: map[string]string{"name": "Use small letters, digits, dots, hyphens and underscores."}})),
		part("waiting", firstStatus(setup(firstRequest{}))),
		part("a request refused", firstStatus(setup(firstRequest{failed: event(403, "path_not_allowed")}))),
		part("the provider’s error", firstStatus(setup(firstRequest{failed: event(401, "")}))),
		part("working", firstStatus(setup(firstRequest{worked: event(200, "")}))),
		part("working, with more requests than were read", firstStatus(setup(firstRequest{worked: event(200, ""), older: true}))),
	)
}

func TestTheGalleryShowsTheUpstreamPagesParts(t *testing.T) {
	page, err := galleryText(shellForGate(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, mark := range []string{`class="welcome"`, `class="credential"`, `class="unencrypted"`, "first-waiting", "Working:", "Still waiting"} {
		if !strings.Contains(page, mark) {
			t.Errorf("no %q in the gallery", mark)
		}
	}
}
