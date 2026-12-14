package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/policy/geoip"
)

// The demo's places. They are documentation addresses (RFC 5737) and
// documentation AS numbers (RFC 5398): they belong to no one, and the countries
// and operators below are made up, so that nothing in the demo points at anyone.
const (
	demoHome   = "203.0.113" // where the keys are normally used from
	demoAbroad = "198.51.100"
)

// demoGeo places the demo's addresses. kman ships no GeoIP database, so the demo
// supplies the two networks it uses as the lookup of the gateway: the same
// seam a database fills, with nothing of a test in the binary.
type demoGeo struct{}

var demoNetworks = []struct {
	prefix netip.Prefix
	info   geoip.Info
}{
	{netip.MustParsePrefix(demoHome + ".0/24"), geoip.Info{Country: "US", ASN: 64500, ASOrg: "Example Cloud Inc"}},
	{netip.MustParsePrefix(demoAbroad + ".0/24"), geoip.Info{Country: "NL", ASN: 64510, ASOrg: "Example Hosting BV"}},
}

func (demoGeo) Lookup(a netip.Addr) geoip.Info {
	for _, n := range demoNetworks {
		if n.prefix.Contains(a) {
			return n.info
		}
	}
	return geoip.Info{}
}

// demoUpstream is the mock upstream: an OpenAI-shaped API that answers every
// request alike and reports what it cost in tokens, which is all kman reads.
type demoUpstream struct {
	l   net.Listener
	srv *http.Server
}

const demoModel = "gpt-5.4"

func startDemoUpstream() (*demoUpstream, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	srv := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, io.LimitReader(r.Body, 1<<20))
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"id":"chatcmpl-demo","object":"chat.completion","model":%q,"choices":[{"index":0,"message":{"role":"assistant","content":"This answer comes from kman demo's mock upstream."},"finish_reason":"stop"}],"usage":{"prompt_tokens":420,"completion_tokens":180,"total_tokens":600}}`, demoModel)
	})}
	go srv.Serve(l)
	return &demoUpstream{l: l, srv: srv}, nil
}

func (u *demoUpstream) port() int { return u.l.Addr().(*net.TCPAddr).Port }

func (u *demoUpstream) Close() { u.srv.Close() }

// demoRun is what the story is told with.
type demoRun struct {
	dir, token string
	clock      *demoClock
	mock       *demoUpstream
	run        running
}

// A call is one request an app, or a thief, makes through the proxy.
type demoCall struct {
	at     time.Time
	secret string
	from   string // the client address, said in X-Forwarded-For
	client string // the User-Agent
}

// tellTheStory makes the demo's install: an upstream, two keys and a decoy,
// then a week of ordinary use, then the three things kman exists to notice. It
// does it by what an operator and their apps would do, through the admin
// service and the proxy, at the times they would have done it, so that every
// place, detection, incident, audit entry and cost is the one kman makes.
func tellTheStory(ctx context.Context, d demoRun) error {
	owner := admin.WithCaller(ctx, admin.Caller{Actor: "owner", ClientIP: "127.0.0.1"})
	svc := d.run.svc
	end := time.Now() // the present, as the story's last moments are told relative to it
	d.clock.at(end.Add(-demoHistory))

	host, off, port := "127.0.0.1", false, d.mock.port()
	if _, err := svc.AddUpstream(owner, admin.AddUpstreamRequest{Name: "demo-openai", Preset: "openai",
		UpstreamSettings: admin.UpstreamSettings{Host: &host, Port: &port, TLS: &off},
		Credential:       &admin.NewCredential{Name: "demo-openai", Secret: "sk-demo-this-is-not-a-real-credential-0123456789"}}); err != nil {
		return fmt.Errorf("add the demo upstream: %w", err)
	}
	keys := map[string]string{}
	for _, name := range []string{"support-bot", "report-job"} {
		k, err := svc.CreateKey(owner, admin.CreateKeyRequest{Name: name, Upstream: "demo-openai", Note: "made by kman demo"})
		if err != nil {
			return fmt.Errorf("create the demo key %s: %w", name, err)
		}
		keys[name] = string(k.Secret)
	}
	decoy, err := svc.CreateCanary(owner, admin.CreateCanaryRequest{Name: "decoy-env", Planted: "the .env file of the billing-service repository", BaseURL: d.run.proxyURL + "/v1"})
	if err != nil {
		return fmt.Errorf("create the demo canary: %w", err)
	}

	hours := func(h float64) time.Time { return end.Add(-time.Duration(h * float64(time.Hour))) }
	var baseline []demoCall
	for day := 9; day >= 2; day-- {
		start := float64(day * 24)
		for i := range 6 { // the bot answers customers all day, from two servers
			baseline = append(baseline, demoCall{hours(start - 9 - 2.5*float64(i)), keys["support-bot"], fmt.Sprintf("%s.%d", demoHome, 10+i%2), "openai-python/1.54.3"})
		}
		for i := range 2 { // the job runs twice a night
			baseline = append(baseline, demoCall{hours(start - 1 - float64(i)), keys["report-job"], demoHome + ".20", "report-job/2.1.0"})
		}
	}
	slices.SortStableFunc(baseline, func(a, b demoCall) int { return a.at.Compare(b.at) })
	if err := d.send(ctx, baseline); err != nil {
		return err
	}
	if err := d.stored(ctx, owner, len(baseline)); err != nil {
		return err
	}

	// A new country, from a new operator, on the bot's key; then the job's key
	// from a program it has never used. The baseline is stored first, so that
	// what is usual is already known when these arrive.
	story := []demoCall{
		{hours(23), keys["report-job"], demoHome + ".20", "report-job/2.1.0"},
		{hours(22), keys["report-job"], demoHome + ".20", "report-job/2.1.0"},
		{hours(20), keys["support-bot"], demoAbroad + ".7", "openai-python/1.54.3"},
		{hours(16), keys["support-bot"], demoHome + ".10", "openai-python/1.54.3"},
		{hours(12), keys["support-bot"], demoHome + ".11", "openai-python/1.54.3"},
		{hours(8), keys["support-bot"], demoHome + ".10", "openai-python/1.54.3"},
		{hours(5), keys["support-bot"], demoHome + ".11", "openai-python/1.54.3"},
		{hours(3), keys["report-job"], demoHome + ".20", "curl/8.5.0"},
		{hours(2), keys["support-bot"], demoHome + ".10", "openai-python/1.54.3"},
		{hours(1), keys["support-bot"], demoHome + ".11", "openai-python/1.54.3"},
	}
	if err := d.send(ctx, story); err != nil {
		return err
	}
	if err := d.stored(ctx, owner, len(baseline)+len(story)); err != nil {
		return err
	}

	// And now, as the dashboard opens: someone reads the decoy out of a repository
	// and tries it.
	d.clock.at(end)
	d.clock.offset.Store(0)
	if err := d.send(ctx, []demoCall{{time.Now(), string(decoy.Secret), demoAbroad + ".77", "curl/8.5.0"}}); err != nil {
		return err
	}
	if err := d.incidents(ctx, owner, 3); err != nil {
		return err
	}
	tok, err := svc.CreateSetupToken(owner, admin.SetupPurposeSetup)
	if err != nil {
		return fmt.Errorf("create the demo setup token: %w", err)
	}
	demoPass := rand.Text() + rand.Text()
	if _, err := svc.CompleteSetup(owner, tok.Token, demoPass, "kman-demo", "127.0.0.1"); err != nil {
		return fmt.Errorf("complete the demo setup: %w", err)
	}
	return nil
}

var demoClient = &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 15 * time.Second}

// send makes each call at its time: the clock stands where the call was made.
func (d demoRun) send(ctx context.Context, calls []demoCall) error {
	body := fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"Hello from the demo"}]}`, demoModel)
	for _, c := range calls {
		d.clock.at(c.at)
		req, err := http.NewRequestWithContext(ctx, "POST", d.run.proxyURL+"/v1/chat/completions", bytes.NewReader([]byte(body)))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+c.secret)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Forwarded-For", c.from)
		req.Header.Set("User-Agent", c.client)
		resp, err := demoClient.Do(req)
		if err != nil {
			return fmt.Errorf("the demo's request to the proxy: %w", err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}
	return nil
}

// stored waits until the events of the story so far are stored: the places and the
// detections come with them.
func (d demoRun) stored(ctx, owner context.Context, n int) error {
	return d.until(ctx, "the demo's traffic to be stored", func() (bool, error) {
		page, err := d.run.svc.Events(owner, admin.EventQuery{Limit: 1000})
		return len(page.Events) >= n, err
	})
}

// incidents waits for n open incidents.
func (d demoRun) incidents(ctx, owner context.Context, n int) error {
	return d.until(ctx, "the demo's incidents to open", func() (bool, error) {
		list, err := d.run.svc.ListIncidents(owner, admin.IncidentQuery{Open: true})
		return len(list.Incidents) >= n, err
	})
}

func (d demoRun) until(ctx context.Context, what string, done func() (bool, error)) error {
	deadline := time.Now().Add(30 * time.Second)
	for {
		ok, err := done()
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("gave up waiting for " + what)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}
