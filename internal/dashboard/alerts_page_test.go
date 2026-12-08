package dashboard

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func (d *live) channels() []admin.Channel {
	d.t.Helper()
	list, err := d.svc.ListChannels(d.asOwner(d.t.Context()))
	if err != nil {
		d.t.Fatal(err)
	}
	return list.Channels
}

// A receiver is a channel's far end: it answers each alert with status.
type receiver struct {
	url string

	mu     sync.Mutex
	status int
	got    []string
}

func newReceiver(t *testing.T) *receiver {
	rec := &receiver{status: http.StatusOK}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		rec.mu.Lock()
		defer rec.mu.Unlock()
		rec.got = append(rec.got, string(body))
		w.WriteHeader(rec.status)
	}))
	t.Cleanup(srv.Close)
	rec.url = srv.URL + "/services/T000/s3cr3t-path"
	return rec
}

func (rec *receiver) answers(status int) {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	rec.status = status
}

func (rec *receiver) received() []string {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	return slices.Clone(rec.got)
}

func (d *live) channelTo(name, address string) admin.Channel {
	d.t.Helper()
	c, err := d.svc.AddChannel(d.asOwner(d.t.Context()), admin.AddChannelRequest{Name: name, Kind: "slack", URL: admin.Secret(address)})
	if err != nil {
		d.t.Fatal(err)
	}
	return c.Channel
}

func TestTheAlertsPageListsChannelsAndNeverAnAddress(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	empty := paneOf(o.get("/ui/alerts").body)
	checkReads(t, empty, "Alerts are off: no channel", "Add a channel")

	d.channel("ops", "high")
	page := o.get("/ui/alerts")
	checkReads(t, paneOf(page.body), "ops", "Slack", "hooks.slack.example", "High and above", "kman channel list")
	if strings.Contains(page.body, "services/T000") {
		t.Error("the page holds the channel's address")
	}
	// Needs attention leads to it, with a channel and without.
	if !strings.Contains(o.get("/ui/").body, `href="/ui/alerts"`) {
		t.Error("no way from Needs attention to the alert channels")
	}
}

func TestAddingAChannelIsReviewedAndItsAddressIsNeverShown(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	typed := url.Values{"step": {"review"}, "name": {"ops"}, "kind": {"slack"}, "min_severity": {"high"}, "warnings": {"on"}}
	review := o.post("/ui/alerts/new", typed)
	checkReads(t, review.body, "Add the alert channel ops?", "kman channel add ops --kind slack --min-severity high",
		"client addresses", "never shows it again")
	if !strings.Contains(review.body, `type="password"`) || !strings.Contains(review.body, "data-secret-field") {
		t.Error("the address is not asked for without echo")
	}
	if len(d.channels()) != 0 {
		t.Fatal("the review added a channel")
	}

	confirmed := url.Values{"step": {"create"}, "name": {"ops"}, "kind": {"slack"}, "min_severity": {"high"}, "warnings": {"on"}}
	// A form that is not the page's script is refused before anything changes.
	confirmed.Set("url", "https://hooks.slack.example/services/T000/B000/s3cr3t")
	if plain := o.do("POST", "/ui/alerts/new", confirmed, "Origin", d.url); plain.status != 400 || len(d.channels()) != 0 {
		t.Fatalf("a plain form added a channel: %d", plain.status)
	}
	// A wrong address is refused, and not shown again.
	wrong := url.Values{}
	for name, v := range confirmed {
		wrong[name] = v
	}
	wrong.Set("url", "http://example.com/s3cr3t-over-plain-http")
	refused := o.post("/ui/alerts/new", wrong)
	if refused.status != 400 || strings.Contains(refused.body, "s3cr3t") {
		t.Fatalf("refusal: %d, holds the address: %v", refused.status, strings.Contains(refused.body, "s3cr3t"))
	}
	checkReads(t, refused.body, "plain http is allowed only to this machine", "Add the alert channel ops?")

	done := o.post("/ui/alerts/new", confirmed)
	if done.status != 200 || strings.Contains(done.body, "s3cr3t") {
		t.Fatalf("adding: %d", done.status)
	}
	got := d.channels()
	if len(got) != 1 || got[0].Name != "ops" || got[0].MinSeverity != "high" || !got[0].LifecycleAlerts {
		t.Fatalf("channels: %+v", got)
	}
	checkReads(t, done.body, "ops", "hooks.slack.example")
}

func TestAWebhooksSigningSecretIsShownOnce(t *testing.T) {
	d := serveDashboard(t)
	o := d.operator()
	done := o.post("/ui/alerts/new", url.Values{"step": {"create"}, "name": {"pager"}, "kind": {"webhook"}, "min_severity": {"medium"},
		"url": {"https://hooks.example.com/s3cr3t"}})
	if done.status != 200 || !strings.Contains(done.body, "kmwhsec_") {
		t.Fatalf("no signing secret: %d", done.status)
	}
	if got := d.channels(); len(got) != 1 || got[0].Kind != "webhook" || got[0].LifecycleAlerts {
		t.Fatalf("channels: %+v", got)
	}
	if strings.Contains(o.get("/ui/alerts").body, "kmwhsec_") {
		t.Error("the signing secret is shown a second time")
	}
}

func TestWhatIsWrongWithAChannelIsSaidNextToItsField(t *testing.T) {
	d := serveDashboard(t)
	d.channel("ops", "")
	o := d.operator()
	for name, want := range map[string]string{"": "use 1 to 63", "No Spaces": "use 1 to 63", "ops": "already has this name"} {
		got := o.post("/ui/alerts/new", url.Values{"step": {"review"}, "name": {name}, "kind": {"slack"}, "min_severity": {"medium"}})
		if got.status != 400 || !strings.Contains(readable(got.body), want) {
			t.Errorf("name %q: %d, want %q in %s", name, got.status, want, readable(got.body))
		}
	}
}

func TestATestAlertIsSentFromThePage(t *testing.T) {
	d := serveDashboard(t)
	rec := newReceiver(t)
	c := d.channelTo("ops", rec.url)
	o := d.operator()
	path := "/ui/alerts/" + c.ID + "/test"

	checkReads(t, paneOf(o.get(path).body), "Send a test alert to ops?", "kman channel test ops")
	if n := len(rec.received()); n != 0 {
		t.Fatalf("opening the confirmation sent %d alerts", n)
	}
	sent := o.post(path, nil)
	if sent.status != 200 || !strings.Contains(sent.body, "Test alert delivered to ops.") || len(rec.received()) != 1 {
		t.Fatalf("test: %d, received %d: %s", sent.status, len(rec.received()), readable(sent.body))
	}
	rec.answers(http.StatusNotFound)
	failed := o.post(path, nil)
	checkReads(t, failed.body, "The test alert did not arrive: the channel answered 404 Not Found")
	if strings.Contains(failed.body, "s3cr3t-path") {
		t.Error("the page holds the channel's address")
	}
}

func TestRemovingAChannelNeedsItsNameTyped(t *testing.T) {
	d := serveDashboard(t)
	c := d.channel("ops", "")
	o := d.operator()
	path := "/ui/alerts/" + c.ID + "/remove"

	checkReads(t, paneOf(o.get(path).body), "Remove the alert channel ops?", "your only channel", "kman channel rm ops")
	refused := o.post(path, url.Values{"confirm_name": {"op"}})
	if refused.status != 400 || len(d.channels()) != 1 {
		t.Fatalf("removed without the name: %d", refused.status)
	}
	removed := o.post(path, url.Values{"confirm_name": {"ops"}})
	if removed.status != 200 || len(d.channels()) != 0 {
		t.Fatalf("remove: %d, %+v", removed.status, d.channels())
	}
	checkReads(t, removed.body, "Alerts are off: no channel")
	if got := o.get(path); got.status != 404 {
		t.Errorf("a removed channel's page: %d", got.status)
	}
	if !slices.Contains(d.actions(), "owner alert_channel.delete") {
		t.Errorf("the removal is not audited under the session's name: %v", d.actions())
	}
}

// A removal could otherwise silence kman without a word leaving the machine, so
// the channel hears of it first, while its address is still there.
func TestAChannelIsToldBeforeItIsRemoved(t *testing.T) {
	d := serveDashboard(t)
	rec := newReceiver(t)
	c := d.channelTo("ops", rec.url)
	o := d.operator()
	if got := o.post("/ui/alerts/"+c.ID+"/remove", url.Values{"confirm_name": {"op"}}); got.status != 400 || len(rec.received()) != 0 {
		t.Fatalf("a refused removal said %d things (%d)", len(rec.received()), got.status)
	}
	o.post("/ui/alerts/"+c.ID+"/remove", url.Values{"confirm_name": {"ops"}})
	said := rec.received()
	if len(said) != 1 {
		t.Fatalf("the removed channel heard %d things, want 1", len(said))
	}
	for _, want := range []string{"HIGH", "being removed", "ops", "owner", "127.0.0.1", "kman channel list"} {
		if !strings.Contains(said[0], want) {
			t.Errorf("the last word lacks %q:\n%s", want, said[0])
		}
	}

	// A channel that does not answer is removed all the same.
	rec.answers(http.StatusInternalServerError)
	c = d.channelTo("broken", rec.url)
	if got := o.post("/ui/alerts/"+c.ID+"/remove", url.Values{"confirm_name": {"broken"}}); got.status != 200 || len(d.channels()) != 0 {
		t.Fatalf("remove: %d, %+v", got.status, d.channels())
	}
}
