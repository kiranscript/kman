package dashboard

// The sample's panes, written with the design system's parts alone.

import (
	"context"
	"io"
	"time"

	"github.com/a-h/templ"
)

// markup writes an element with the given children, for the little a sample
// needs besides the parts.
func markup(open, close string, children ...templ.Component) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		if _, err := io.WriteString(w, open); err != nil {
			return err
		}
		for _, c := range children {
			if err := c.Render(ctx, w); err != nil {
				return err
			}
		}
		_, err := io.WriteString(w, close)
		return err
	})
}

func words(s string) templ.Component { return markup("", "", untrusted(s)) }

func paragraph(children ...templ.Component) templ.Component {
	return markup("<p>", "</p>", children...)
}

func button(path, label, class string) templ.Component {
	return markup(`<form method="post" hx-post="`+path+`" hx-target="#pane"><button type="submit" class="button `+class+`">`, `</button></form>`, words(label))
}

func titled(title string, children ...templ.Component) templ.Component {
	return markup(`<section class="section"><h2>`+title+`</h2>`, `</section>`, children...)
}

func sampleOpened() time.Time { return time.Now().Add(-22 * time.Minute) }

func sampleSummary() templ.Component {
	return templ.Join(
		paneHeader(paneHead{title: "Today", meta: words("Nothing is selected. Open an incident from the list.")}),
		gaugeRow(
			gauge{label: "Spend today", value: "$18.22", note: "Across 6 keys"},
			gauge{label: "Open incidents", value: "4", note: "1 critical"},
			gauge{label: "Active keys", value: "6", note: "1 disabled"},
		),
	)
}

func sampleIncident() templ.Component {
	disable := []string{"kman", "key", "disable", "k7Qm2xPa", "--incident", "1"}
	return templ.Join(
		paneHeader(paneHead{
			title:  "ci-deploy",
			badges: []templ.Component{severityBadge(severityHigh), stateBadge(stateOpen)},
			meta:   markup("", "", words("Incident 1 · opened "), relTime(sampleOpened()), words(" · 5 detections")),
		}),
		paragraph(words("212 requests from 128.199.40.17 (SG, AS14061 DigitalOcean). Its "), hint("Client"), words(" is "), untrusted("python-requests/2"), words(".")),
		paragraph(words("Path seen: "), untrusted(hostile)),
		liveRegion("incident-note", markup(`<div class="field"><label for="note">Your note (not saved)</label><input id="note" type="text" autocomplete="off">`, `</div>`)),
		checklist(
			step{title: "Seen it", state: stepDone, why: "Acknowledged by owner."},
			step{title: "Was this you?", state: stepCurrent, body: templ.Join(
				paragraph(words("A new CI runner, VPN or office?")),
				button("/ui/sample/ack", "Yes, this was me", ""),
			)},
			step{title: "Contain it", state: stepAhead, body: inlineConfirm(confirmation{
				id: "disable", title: "Disable ci-deploy?",
				does:     []string{"Refuses every request with this key from the next one on."},
				spares:   []string{"The key, its policy, its spend and its history stay.", "The incident stays open."},
				undoable: true, undo: "Enable the key again whenever you like.",
				command: disable, action: "/ui/sample/change", submit: "Disable key", danger: true, cancel: "/ui/incidents/1",
			})},
			step{title: "Replace the secret", state: stepAhead, body: command([]string{"kman", "key", "rotate", "k7Qm2xPa", "--incident", "1"})},
			step{title: "Did the real credential leak?", state: stepBlocked, why: "Contain the key first."},
			step{title: "Close it", state: stepAhead},
		),
		liveRegion("incident-timeline", titled("Timeline", paragraph(words("Opened: new country SG. Alert sent.")))),
	)
}

func sampleKey() templ.Component {
	return templ.Join(
		paneHeader(paneHead{
			title:   "ci-deploy",
			badges:  []templ.Component{stateBadge(stateActive)},
			meta:    words("k7Qm2xPa · openai / openai-prod"),
			actions: button("/ui/sample/rotate", "Rotate", "button-primary"),
		}),
		gaugeRow(
			gauge{label: "Today", value: "$4.12", limit: "$10.00", used: 0.41},
			gauge{label: "This month", value: "$132.40", limit: "$150.00", used: 0.88, ticks: []float64{0.5, 0.8}, projected: 1.1, note: "Projected $165.00"},
			gauge{label: "Expires", value: "23 days", locked: true, note: "Set when the key was created", status: &look{"neutral", iconClock, "Expires 24 Dec"}},
		),
		inlineConfirm(confirmation{
			id: "revoke", title: "Revoke ci-deploy?",
			does:    []string{"Ends the key for good."},
			spares:  []string{"Its history stays.", "Other keys on the credential keep working."},
			undo:    "The key can never be used again.",
			command: []string{"kman", "key", "revoke", "k7Qm2xPa"}, action: "/ui/sample/change",
			submit: "Revoke permanently", danger: true, cancel: "/ui/keys/k1", typedName: "ci-deploy",
		}),
	)
}

func sampleChanged(n int64) templ.Component {
	return templ.Join(sampleIncident(), done("Change "+count(n)+" made."))
}
