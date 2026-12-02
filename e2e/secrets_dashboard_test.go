package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
)

// The dashboard's part of the planted-secrets session. Each page that takes or
// shows a secret is driven twice, while kman serves: as the page's script asks
// it, over HTTP, and, where a browser is named, in a browser with a profile on
// disk. Everything the dashboard sends, but the one response and the one modal
// that show a new secret, joins what the session searches, as do the browser's
// profile and cache.
//
// A page's ticket appends its steps to dashboardSecretSteps from an init
// function in a secrets_<section>_test.go of its own.

type dashboardSecretStep struct {
	name string
	// prepare makes what the step needs, with the CLI and the proxy.
	prepare func(t *testing.T, d *dashboardSecrets)
	// pages works the step over HTTP, and browser in a browser.
	pages   func(t *testing.T, d *dashboardSecrets, p *dashboardPages)
	browser func(t *testing.T, d *dashboardSecrets, p *dashboardTab)
}

var dashboardSecretSteps []dashboardSecretStep

type dashboardSecrets struct {
	h    *home
	s    *server
	said *searchSurfaces

	mu      sync.Mutex
	planted []planted
}

// plant adds a secret the session must find nowhere. fragment is a part of it
// that would give it away.
func (d *dashboardSecrets) plant(name, secret, fragment string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.planted = append(d.planted, planted{name: name, secret: secret, fragments: []string{fragment}})
}

// shown finds the new virtual keys a modal shows.
var shownKey = regexp.MustCompile(`kmn_[0-9A-Za-z]{8}_[0-9A-Za-z]{49}`)

// dashboardPages is a signed-in page's requests, made without a browser.
type dashboardPages struct {
	t      *testing.T
	d      *dashboardSecrets
	host   string
	cookie string
}

func (p *dashboardPages) request(ctx context.Context, method, path string, form url.Values, headers ...string) *http.Response {
	p.t.Helper()
	r, err := http.NewRequestWithContext(ctx, method, "http://"+p.d.s.admin+path, strings.NewReader(form.Encode()))
	if err != nil {
		p.t.Fatal(err)
	}
	r.Host = p.host
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if p.cookie != "" {
		r.Header.Set("Cookie", p.cookie)
	}
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	resp, err := (&http.Client{Transport: &http.Transport{Proxy: nil}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(r)
	if err != nil {
		p.t.Fatalf("%s %s: %v", method, path, err)
	}
	return resp
}

func (p *dashboardPages) read(resp *http.Response) string {
	p.t.Helper()
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		p.t.Fatal(err)
	}
	return string(body)
}

// get reads a page, which joins what is searched.
func (p *dashboardPages) get(path string) string {
	p.t.Helper()
	resp := p.request(p.t.Context(), "GET", path, nil)
	body := p.read(resp)
	if resp.StatusCode != http.StatusOK {
		p.t.Errorf("dashboard GET %s: %d", path, resp.StatusCode)
	}
	p.d.said.add("dashboard page "+path, headerText(resp.Header)+body)
	return body
}

// post is a change as the page's script makes it. It returns the answer split
// at the modal that shows new secrets: before it is searched, as every answer
// is, and the modal is where a secret is meant to be.
func (p *dashboardPages) post(path string, form url.Values, status int) (modal string) {
	p.t.Helper()
	resp := p.request(p.t.Context(), "POST", path, form,
		"HX-Request", "true", "HX-Target", "pane", "Origin", "http://"+p.host, "Sec-Fetch-Site", "same-origin")
	body := p.read(resp)
	if resp.StatusCode != status {
		p.t.Errorf("dashboard POST %s: %d, want %d", path, resp.StatusCode, status)
	}
	before, modal, _ := strings.Cut(body, `<div id="modal"`)
	p.d.said.add("dashboard answer to POST "+path, headerText(resp.Header)+before)
	return modal
}

// follow opens a page's live stream. The function it returns waits for the
// stream to say what is awaited, ends it, and adds all it said to what is
// searched.
func (p *dashboardPages) follow(path string) func(awaited string) {
	p.t.Helper()
	page := p.get(path)
	m := regexp.MustCompile(`name="kman-page" content="([A-Z2-7]+)"`).FindStringSubmatch(page)
	if m == nil {
		p.t.Fatalf("%s names no page", path)
	}
	ctx, leave := context.WithCancel(p.t.Context())
	resp := p.request(ctx, "GET", "/ui/stream?page="+m[1]+"&path="+url.QueryEscape(path), nil)
	var mu sync.Mutex
	var frames bytes.Buffer
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer resp.Body.Close()
		lines := bufio.NewReader(resp.Body)
		for {
			line, err := lines.ReadString('\n')
			mu.Lock()
			frames.WriteString(line)
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	heard := func() string {
		mu.Lock()
		defer mu.Unlock()
		return frames.String()
	}
	return func(awaited string) {
		p.t.Helper()
		for deadline := time.Now().Add(10 * time.Second); !strings.Contains(heard(), awaited); time.Sleep(50 * time.Millisecond) {
			if time.Now().After(deadline) {
				p.t.Errorf("the stream of %s never said %q", path, awaited)
				break
			}
		}
		leave()
		<-done
		p.d.said.add("dashboard live stream of "+path, heard())
	}
}

// dashboardTab is a signed-in browser, with its profile on disk.
type dashboardTab struct {
	ctx    context.Context
	origin string
	// showing names the paths whose answers to a POST show secrets.
	showing map[string]bool
}

// pagesSession signs in by pasting an admin token, as the form does.
func (d *dashboardSecrets) pagesSession(t *testing.T, adminToken string) *dashboardPages {
	t.Helper()
	link := dashboardLink(t, d.h)
	p := &dashboardPages{t: t, d: d, host: link.Host}
	resp := p.request(t.Context(), "POST", "/ui/login", url.Values{"token": {adminToken}}, "Origin", "http://"+link.Host)
	body := p.read(resp)
	cookie, _, _ := strings.Cut(resp.Header.Get("Set-Cookie"), ";")
	if resp.StatusCode != http.StatusSeeOther || cookie == "" {
		t.Fatalf("dashboard sign-in with a pasted token: %d", resp.StatusCode)
	}
	d.said.add("dashboard answer to the pasted token", resp.Header.Get("Location")+body)
	p.cookie = cookie
	return p
}

// inBrowser runs the steps in one browser, and searches what it was sent and
// what it left on disk.
func (d *dashboardSecrets) inBrowser(t *testing.T) {
	t.Helper()
	profile, err := os.MkdirTemp(d.h.root, "browser-profile")
	if err != nil {
		t.Fatal(err)
	}
	link := dashboardLink(t, d.h)
	// Every page ticket's steps share this browser.
	ctx := dashboardBrowserFor(t, 3*time.Minute, chromedp.UserDataDir(profile))
	tab := &dashboardTab{ctx: ctx, origin: link.Scheme + "://" + link.Host, showing: map[string]bool{}}

	// Every answer's body but those that show secrets, and every frame of a live
	// stream. A body is asked for once it has all arrived.
	var mu sync.Mutex
	asked := map[network.RequestID]string{}
	var finished []network.RequestID
	if err := chromedp.Listen(ctx, func(event any) {
		mu.Lock()
		defer mu.Unlock()
		switch e := event.(type) {
		case *network.EventRequestWillBeSent:
			asked[e.RequestID] = e.Request.Method + " " + e.Request.URL
		case *network.EventLoadingFinished:
			finished = append(finished, e.RequestID)
		case *network.EventEventSourceMessageReceived:
			d.said.add("browser's live stream", e.EventName+" "+e.Data)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := chromedp.Call(ctx, network.Enable, network.EnableParams{}); err != nil {
		t.Fatal(err)
	}
	bodies := 0
	collect := func() {
		mu.Lock()
		ready := finished
		finished = nil
		mu.Unlock()
		for _, id := range ready {
			mu.Lock()
			request := asked[id]
			mu.Unlock()
			method, address, _ := strings.Cut(request, " ")
			if method == "POST" && tab.showing[strings.TrimPrefix(address, tab.origin)] {
				continue
			}
			// A body the browser no longer holds, such as a page left behind, is
			// one the HTTP session has read.
			if got, err := chromedp.Call(ctx, network.GetResponseBody, network.GetResponseBodyParams{RequestID: id}); err == nil {
				d.said.add("browser's answer to "+request, string(got.Body))
				bodies++
			}
		}
	}
	signInBrowser(t, ctx, link)
	for _, step := range dashboardSecretSteps {
		if step.browser != nil {
			step.browser(t, d, tab)
			collect()
		}
	}
	if bodies == 0 {
		t.Error("no answer to the browser was searched")
	}
	if err := chromedp.Cancel(ctx); err != nil {
		t.Fatalf("closing the browser: %v", err)
	}

	// The profile, its cache among it, as the browser left it. Text the browser
	// keeps as UTF-16 reads as itself once its zero bytes are gone.
	files, visited := 0, false
	if err := filepath.WalkDir(profile, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		files++
		visited = visited || bytes.Contains(raw, []byte("kman.localhost"))
		name := "browser profile " + strings.TrimPrefix(path, profile)
		d.said.add(name, string(raw))
		d.said.add(name+" as UTF-16", string(bytes.ReplaceAll(raw, []byte{0}, nil)))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if files < 10 || !visited {
		t.Errorf("the browser profile holds %d files and nothing of the dashboard: it was not searched", files)
	}
}

// dashboardSecretSession runs the dashboard's part of the session and returns
// the secrets it planted.
func dashboardSecretSession(t *testing.T, h *home, s *server, said *searchSurfaces, adminToken string) []planted {
	t.Helper()
	d := &dashboardSecrets{h: h, s: s, said: said}
	for _, step := range dashboardSecretSteps {
		if step.prepare != nil {
			step.prepare(t, d)
		}
	}
	pages := d.pagesSession(t, adminToken)
	for _, step := range dashboardSecretSteps {
		if step.pages != nil {
			step.pages(t, d, pages)
		}
	}
	if browserNamed() {
		d.inBrowser(t)
	}
	return d.planted
}
