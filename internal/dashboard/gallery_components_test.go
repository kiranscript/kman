package dashboard

import (
	"strings"
	"time"

	"github.com/a-h/templ"
)

const galleryOrigin = "/ui/gallery"

func ago(d time.Duration) templ.Component { return relTime(time.Now().Add(-d)) }

func init() {
	rows := []listRow{
		{ID: "g1", Href: "/ui/incidents/1", Title: "ci-deploy", Sub: "New country and new client · 5 detections", Badge: severityBadge(severityHigh), Meta: ago(22 * time.Minute), Tag: stateBadge(stateOpen)},
		{ID: "g2", Href: "/ui/incidents/2", Title: "canary-dotenv", Sub: "Canary used · 3 detections", Badge: severityBadge(severityCritical), Meta: ago(time.Minute), Tag: stateBadge(stateOpen), Unread: true},
		{ID: "g3", Href: "/ui/incidents/3", Title: "web-chat-prod", Sub: "New network · 1 detection", Badge: severityBadge(severityLow), Meta: ago(3 * time.Hour), Tag: stateBadge(stateAcknowledged), Inserted: true},
		{ID: "g4", Href: "/ui/incidents/4", Title: "a-key-with-a-name-so-long-that-it-cannot-fit-in-the-width-of-a-row", Sub: "A second line that is also much too long to be shown in full in a list row", Badge: severityBadge(severityMedium), Meta: ago(26 * time.Hour)},
		{ID: "g5", Href: "/ui/incidents/5", Title: hostile, Sub: hostile, Meta: ago(90 * 24 * time.Hour), Tag: stateBadge(stateQuiet)},
	}
	disable := []string{"kman", "key", "disable", "k7Qm2xPa", "--incident", "12"}
	signIn := []string{"kman", "dashboard", "--next", "/ui/incidents/12"}

	exhibitOf("Rail",
		specimen{"items: current, with a count, without, and a count too long", func(s *Server) templ.Component {
			items := []templ.Component{
				railItem(s.sections[0], true, 4), railItem(s.sections[1], false, 128), railItem(s.sections[2], false, 0),
			}
			return markup(`<div class="rail"><ul>`, `</ul></div>`, items...)
		}},
		part("connection sign", markup(`<div class="rail">`, `</div>`, linkState("connecting"), linkState("live"), linkState("off"), linkState("lost"), linkState("restarted"), linkState("ended"))),
	)
	exhibitOf("List",
		part("rows: unread, selected, live-inserted, long, hostile", listPanel(listView{id: "gallery", title: "Needs attention", note: "Most severe first", rows: rows}, "/ui/incidents/1")),
		part("empty", listPanel(listView{id: "gallery-empty", title: "Keys", empty: &empty{icon: iconCheckRing, title: "Nothing needs attention", text: "No incident is open. Last request 2 min ago."}}, "")),
		part("new rows waiting, and a row no longer listed", markup(`<ul class="rows">`, `</ul>`,
			markup(`<li><button type="button" class="new-pill">`, `</button></li>`, icon(iconArrowUp), words("3 new")),
			markup(`<li class="row-item is-gone"><a class="row" href="/ui/gallery"><span class="row-line"><span class="row-title">staging-batch</span></span><span class="row-line"><span class="row-sub">Spend spike</span></span><span class="row-line row-badges">`, `</span></a></li>`, severityBadge(severityHigh)),
		)),
	)
	exhibitOf("Pane header",
		part("badges, meta and actions", paneHeader(paneHead{title: "ci-deploy", badges: []templ.Component{severityBadge(severityHigh), stateBadge(stateOpen)},
			meta: words("Incident 12 · opened 22 min ago · 5 detections"), actions: button("/ui/gallery", "Acknowledge", "button-primary")})),
		part("a hostile title", paneHeader(paneHead{title: hostile})),
		part("changed behind the operator", markup(`<button type="button" class="pane-changed">`, `</button>`, icon(iconArrowUp), words("This page has changed. Show it"))),
	)
	var severities, states []templ.Component
	for _, s := range []severity{severityCritical, severityHigh, severityMedium, severityLow, "unheard-of"} {
		severities = append(severities, severityBadge(s))
	}
	for _, s := range []state{stateOpen, stateAcknowledged, stateQuiet, stateConfirmed, stateFalsePositive, stateExpired, stateActive, stateDisabled, stateRevoked, stateArmed, stateFired, stateAtRisk} {
		states = append(states, stateBadge(s))
	}
	exhibitOf("Badges",
		part("severity", markup(`<div class="actions">`, `</div>`, severities...)),
		part("state", markup(`<div class="actions">`, `</div>`, states...)),
	)
	exhibitOf("Gauge",
		part("within, near and past the limit", gaugeRow(
			gauge{label: "Today", value: "$4.12", limit: "$10.00", used: 0.41},
			gauge{label: "This month", value: "$132.40", limit: "$150.00", used: 0.88, ticks: []float64{0.5, 0.8}, note: "Soft budgets at 50% and 80%"},
			gauge{label: "Requests", value: "$10.04", limit: "$10.00", used: 1.004},
		)),
		part("projected past, locked, and no limit", gaugeRow(
			gauge{label: "This month", value: "$61.40", limit: "$150.00", used: 0.41, projected: 1.2, note: "Projected $180.00"},
			gauge{label: "Expires", value: "6 days", locked: true, note: "Set when the key was created", status: &look{"warn", iconHigh, "Expires soon"}},
			gauge{label: "Today", value: "$0.80"},
		)),
	)
	exhibitOf("Checklist",
		part("done, current, later and blocked", checklist(
			step{title: "Seen it", state: stepDone, why: "Acknowledged by owner."},
			step{title: "Was this you?", state: stepCurrent, body: paragraph(words("A new CI runner, VPN or office?"))},
			step{title: "Contain it", state: stepAhead},
			step{title: "Did the real credential leak?", state: stepBlocked, why: "Contain the key first."},
		)),
	)
	exhibitOf("Confirm",
		part("inline, can be undone", inlineConfirm(confirmation{id: "g-disable", title: "Disable ci-deploy?",
			does: []string{"Refuses every request with this key from the next one on."}, spares: []string{"The key, its policy, its spend and its history stay."},
			undoable: true, undo: "Enable the key again whenever you like.", command: disable, action: galleryOrigin, submit: "Disable key", cancel: galleryOrigin})),
		part("typed name, cannot be undone", inlineConfirm(confirmation{id: "g-revoke", title: "Revoke ci-deploy?",
			does: []string{"Ends the key for good."}, spares: []string{"Its history stays.", "Other keys on the credential keep working."},
			undo: "The key can never be used again.", command: []string{"kman", "key", "revoke", "k7Qm2xPa"}, action: galleryOrigin, submit: "Revoke permanently", danger: true, cancel: galleryOrigin, typedName: "ci-deploy"})),
		part("takes a secret", inlineConfirm(confirmation{id: "g-compromise", title: "Replace the credential openai-prod?",
			does: []string{"Replaces the credential and rotates every key that uses it."}, spares: []string{"Canaries keep their secrets."},
			undo: "The old secrets stop working at once.", command: []string{"kman", "credential", "compromise", "openai-prod"}, action: galleryOrigin, submit: "Replace and rotate", danger: true, cancel: galleryOrigin, needScript: true,
			fields: markup(`<div class="field"><label for="g-secret">New provider key</label><input id="g-secret" name="secret" type="password" autocomplete="off">`, `</div>`)})),
	)
	exhibitOf("Show-once secret",
		part("the only modal, drawn in place", secretDialog(secretView{title: "New secret for ci-deploy", note: "The previous secret keeps working for 24 hours.",
			secrets: []shownSecret{{name: "ci-deploy", value: sampleSecret}}}, true)),
	)
	exhibitOf("Text someone else chose",
		part("controls and bidirectional characters", paragraph(untrusted(hostile))),
		part("zero-width, separators and broken bytes", paragraph(untrusted("pay\u200bments\u2028line\u2029par\x00nul\x1b[31mred \xff\xfe end"))),
		part("long and unbroken", paragraph(untrusted(strings.Repeat("A", 240)))),
	)
	exhibitOf("Command",
		part("with a copy button", command(disable)),
		part("quoted for a shell", command([]string{"kman", "known-source", "add", "203.0.113.0/24", "--label", "Bob's office; rm -rf ~"})),
		part("holding characters that do not show", command([]string{"kman", "key", "disable", "name\nkman key revoke other"})),
	)
	exhibitOf("Empty, loading, error",
		part("empty state", emptyState(empty{icon: iconKey, title: "No keys yet", text: "Create one for your app.", command: []string{"kman", "key", "create", "my-app", "--upstream", "openai"}})),
		part("skeleton of a list", skeletonList()),
		part("skeleton of a pane", skeletonPane()),
		part("error with the next step", errorState(failure{title: "This page could not be loaded", happened: "kman could not read what it shows. Nothing was changed.",
			next: "Look at the log of kman serve for the reason, then try again.", command: []string{"kman", "incidents"}, retry: galleryOrigin, home: true})),
		part("a list that failed", listFailed(galleryOrigin)),
	)
	exhibitOf("Toast",
		part("good, passing, warning", markup(`<div class="toasts">`, `</div>`,
			toast(look{"good", iconCheckRing, "Key disabled. It takes effect on the next request."}),
			toast(look{"info", iconClock, "This page only just appeared, so nothing was changed. Try again."}),
			toast(look{"warn", iconOffline, "Nothing was sent: this page cannot trust the server right now."}))),
	)
	exhibitOf("Relative time",
		part("hover for the exact local time", paragraph(ago(10*time.Second), words(" · "), ago(5*time.Minute), words(" · "), ago(3*time.Hour), words(" · "),
			ago(5*24*time.Hour), words(" · "), ago(-23*24*time.Hour), words(" · "), ago(400*24*time.Hour))),
	)
	exhibitOf("Glossary hint",
		part("a term and its button", paragraph(words("This key is a "), hint("Canary key"), words(" with a "), hint("Grace period"), words("."))),
	)
	exhibitOf("Table",
		part("rows of facts", markup(`<table class="table"><thead><tr><th>Source</th><th>Requests</th></tr></thead><tbody><tr><td>140.82.112.0/20</td><td>1,840</td></tr><tr><td>128.199.40.17</td><td>212</td></tr></tbody></table>`, "")),
	)
	exhibitOf("Page states",
		part("live updates lost", markup(`<div class="link-notice">`, `</div>`, noticeLost())),
		part("server unreachable", markup(`<div class="link-notice">`, `</div>`, noticeUnreachable())),
		part("kman restarted, or something else", markup(`<div class="link-notice">`, `</div>`, noticeRestarted(signIn))),
		part("live updates off", markup(`<div class="link-notice">`, `</div>`, noticeOff())),
		part("session ended", markup(`<div class="link-notice">`, `</div>`, noticeEnded(signIn))),
		part("resumed", markup(`<div class="toasts">`, `</div>`, toast(look{"good", iconCheckRing, "Live updates resumed."}))),
	)
	exhibitOf("Keyboard shortcuts",
		specimen{"the sheet", func(s *Server) templ.Component {
			return markup(`<div class="sheet">`, `</div>`, shortcutContent("gallery-shortcuts", s.sections))
		}},
	)
}
