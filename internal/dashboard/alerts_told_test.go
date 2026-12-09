package dashboard

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// channel adds a Slack alert channel with the given minimum severity.
func (d *live) channel(name, minSeverity string) admin.Channel {
	d.t.Helper()
	c, err := d.svc.AddChannel(d.asOwner(d.t.Context()), admin.AddChannelRequest{Name: name, Kind: "slack",
		URL: "https://hooks.slack.example/services/T000/B000/" + admin.Secret(name), MinSeverity: minSeverity})
	if err != nil {
		d.t.Fatal(err)
	}
	return c.Channel
}

func TestAnIncidentNoChannelTakesSaysNobodyWasTold(t *testing.T) {
	for name, channels := range map[string][]string{
		"no channel":             nil,
		"every channel above it": {"critical"},
	} {
		t.Run(name, func(t *testing.T) {
			d := serveDashboard(t)
			d.upstream("openai")
			k := d.key("api", "openai", safePolicy)
			for i, min := range channels {
				d.channel("c"+strconv.Itoa(i), min)
			}
			i := d.fire(k.Key.ID, "new_country", store.SeverityHigh, 0, newCountry("FR"))

			pane := paneOf(d.operator().get(incidentPath(i.ID)).body)
			said := readable(pane)
			for _, want := range []string{"No alert channel took this: nobody was told.", "kman channel add '<name>' --kind slack"} {
				if !strings.Contains(said, want) {
					t.Errorf("the page lacks %q: %s", want, said)
				}
			}
			if strings.Contains(said, "Link used in alerts") {
				t.Error("the page still says an alert carried the link")
			}
		})
	}
}

func TestAnIncidentAChannelTakesShowsTheLinkAlertsCarry(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("api", "openai", safePolicy)
	d.channel("ops", "high")
	i := d.fire(k.Key.ID, "new_country", store.SeverityHigh, -time.Minute, newCountry("FR"))

	said := readable(paneOf(d.operator().get(incidentPath(i.ID)).body))
	if !strings.Contains(said, "Link used in alerts "+d.url+incidentPath(i.ID)) || strings.Contains(said, "nobody was told") {
		t.Errorf("a channel takes this incident: %s", said)
	}
}

// A channel added after an incident last fired has heard nothing of it.
func TestAChannelAddedSinceAnIncidentFiredDidNotHearOfIt(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("api", "openai", safePolicy)
	i := d.fire(k.Key.ID, "new_country", store.SeverityHigh, time.Hour, newCountry("FR"))
	d.channel("ops", "")

	said := readable(paneOf(d.operator().get(incidentPath(i.ID)).body))
	if !strings.Contains(said, "nobody was told") || !strings.Contains(said, "added since") {
		t.Errorf("the channel did not hear of it: %s", said)
	}
}

func TestNeedsAttentionSaysAlertsAreOffWhileThereIsNoChannel(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	d.key("api", "openai", safePolicy)
	o := d.operator()

	page := o.get("/ui/").body
	checkRows(t, page,
		[]string{"all-clear", "No open incident"},
		[]string{"alerts-off", "Alerts are off: no channel", "kman will tell nobody about a leak"},
	)
	said := readable(paneOf(page))
	for _, want := range []string{"Alerts are off: no channel.", "kman channel add '<name>' --kind slack"} {
		if !strings.Contains(said, want) {
			t.Errorf("the pane lacks %q: %s", want, said)
		}
	}
	if strings.Contains(page, "Nothing needs attention") {
		t.Error("with alerts off, something needs attention")
	}

	d.channel("ops", "critical")
	page = o.get("/ui/").body
	checkRows(t, page, []string{"all-clear", "Nothing needs attention"})
	if strings.Contains(page, "Alerts are off") {
		t.Errorf("a channel exists: %s", readable(page))
	}
}
