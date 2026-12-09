package dashboard

// An incident's page (SPEC §13): what happened, in words with the raw values
// beneath, the response checklist, which ticks itself from state, and the
// timeline. /ui/incidents/<id> is the stable link alerts carry; a path below it
// is the same page with one action's confirmation open.

import (
	"cmp"
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

type incidentPage struct {
	detail admin.IncidentDetail
	key    admin.Key
	canary *admin.Canary // set for a canary's incident
	// credential is the key's, nil when it has none or it is deleted.
	credential *admin.Credential
	keys       []admin.Key // every key but the canaries
	link       string      // the stable link
	// heard says an alert channel was told of this incident, and addedSince that
	// one which takes it was added after it last fired.
	heard, addedSince bool
	now               time.Time
	// open is the action whose confirmation is shown, and option the choice made
	// in it.
	open, option string
	// refused says why the change just asked for was not made.
	refused *failure
}

func (p *incidentPage) id() int64       { return p.detail.ID }
func (p *incidentPage) path() string    { return incidentPath(p.detail.ID) }
func (p *incidentPage) keyName() string { return p.detail.KeyLabel() }
func (p *incidentPage) resolved() bool  { return p.detail.State == admin.IncidentResolved }

// forThis is the incident a command is done for: this one until it is resolved,
// since a command takes only an unresolved incident.
func (p *incidentPage) forThis() int64 {
	if p.resolved() {
		return 0
	}
	return p.detail.ID
}

// action is the entry the timeline holds of action, if any.
func (p *incidentPage) action(actions ...string) (admin.AuditEntry, bool) {
	for i := len(p.detail.Actions) - 1; i >= 0; i-- {
		if slices.Contains(actions, p.detail.Actions[i].Action) {
			return p.detail.Actions[i], true
		}
	}
	return admin.AuditEntry{}, false
}

// parseIncidentPath reads /ui/incidents/<id>[/<action>[/<option>]].
func parseIncidentPath(path string) (id int64, action, option string, ok bool) {
	rest, ok := strings.CutPrefix(path, "/ui/incidents/")
	parts := strings.Split(rest, "/")
	if !ok || len(parts) > 3 {
		return 0, "", "", false
	}
	id, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != parts[0] {
		return 0, "", "", false
	}
	if len(parts) > 1 {
		action = parts[1]
	}
	if len(parts) > 2 {
		option = parts[2]
	}
	known, found := incidentActions[action]
	if len(parts) > 1 && (!found || (len(parts) > 2 && !slices.Contains(known.options, option))) {
		return 0, "", "", false
	}
	return id, action, option, true
}

// readIncident reads everything an incident's page shows.
func (s *Server) readIncident(ctx context.Context, id int64) (*incidentPage, error) {
	detail, err := s.auth.GetIncident(ctx, admin.IncidentRef{ID: id})
	if err != nil {
		return nil, err
	}
	p := &incidentPage{detail: detail, link: s.origin.String() + incidentPath(id), now: clock(ctx)}
	if p.key, err = s.auth.GetKey(ctx, admin.KeyRef{ID: detail.KeyID}); err != nil {
		return nil, err
	}
	channels, err := s.auth.ListChannels(ctx)
	if err != nil {
		return nil, err
	}
	p.heard, p.addedSince = whoHeard(channels.Channels, detail.Incident)
	if p.key.Kind == canaryKind {
		c, err := s.auth.GetCanary(ctx, admin.CanaryRef{ID: detail.KeyID})
		if err != nil {
			return nil, err
		}
		p.canary = &c
		return p, nil
	}
	upstreams, err := s.auth.ListUpstreams(ctx)
	if err != nil {
		return nil, err
	}
	for _, u := range upstreams.Upstreams {
		for _, c := range u.Credentials {
			if c.ID == p.key.CredentialID {
				p.credential = &c
			}
		}
	}
	keys, err := s.auth.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return nil, err
	}
	p.keys = keys.Keys
	return p, nil
}

// whoHeard says whether a channel was told of the incident: one that takes its
// severity and was there when it last fired. addedSince says there is one that
// takes it, added too late to have heard.
func whoHeard(channels []admin.Channel, i admin.Incident) (heard, addedSince bool) {
	for _, c := range channels {
		switch {
		case !c.Takes(i.Severity):
		case c.CreatedAt.After(i.LastFiredAt):
			addedSince = true
		default:
			return true, false
		}
	}
	return false, addedSince
}

// canaryKind is the kind the admin API gives a canary.
const canaryKind = "canary"

func missingIncident() view {
	return view{title: "No such incident", status: 404, pane: errorState(failure{
		title:    "No such incident",
		happened: "There is no incident at this address.",
		next:     "Check the link, or look at the incidents there are.",
		command:  []string{"kman", "incidents"},
		home:     true,
	})}
}

// view is the incident's page. Its path is the incident's own, whatever
// confirmation is open: it is the row the list marks, and where signing in again
// returns to.
func (p *incidentPage) view(pane templ.Component) view {
	return view{title: "Incident " + strconv.FormatInt(p.id(), 10) + ": " + visible(p.keyName()), pane: pane, path: p.path()}
}

// --- What happened ----------------------------------------------------------

// A sighting is the detections that saw the same thing.
type sighting struct {
	rule, severity string
	evidence       admin.IncidentEvidence
	times          int
	first, last    time.Time
}

// shownSightings is how many sightings are shown before the rest are folded.
const shownSightings = 3

// sightings groups the incident's detections by what they saw, the most severe
// first and then the earliest.
func (p *incidentPage) sightings() []sighting {
	type seen struct {
		rule     string
		evidence admin.IncidentEvidence
	}
	at := map[seen]int{}
	var out []sighting
	for _, d := range p.detail.Detections {
		k := seen{d.Rule, d.Evidence}
		i, ok := at[k]
		if !ok {
			i = len(out)
			at[k] = i
			out = append(out, sighting{rule: d.Rule, severity: d.Severity, evidence: d.Evidence, first: d.Time})
		}
		out[i].times++
		out[i].last = d.Time
	}
	slices.SortStableFunc(out, func(a, b sighting) int {
		return cmp.Or(severityRank[severity(b.severity)]-severityRank[severity(a.severity)], a.first.Compare(b.first))
	})
	return out
}

func asText(asn int64, org string) string {
	if asn == 0 {
		return ""
	}
	return strings.TrimSpace("AS" + strconv.FormatInt(asn, 10) + " " + org)
}

// whenSeen says when, and how often.
func (g sighting) whenSeen() []said {
	if g.times == 1 {
		return []said{when(g.last)}
	}
	return []said{own(strconv.Itoa(g.times) + " times, last "), when(g.last)}
}

// sentences are what a sighting means, in plain words.
func (g sighting) sentences() [][]said {
	e := g.evidence
	var out [][]said
	was := func(lead, what string) {
		if what == "" {
			out = append(out, []said{own(lead + ".")})
		} else {
			out = append(out, []said{own(lead + ": "), theirs(what), own(".")})
		}
	}
	location := true
	switch g.rule {
	case admin.RuleNewCountry:
		was("This key was used from a country it had never been used from", e.Country)
	case admin.RuleNewASN:
		was("This key was used from a network operator it had never been used from", asText(e.ASN, e.ASOrg))
	case admin.RuleNewNetwork:
		if e.Network == "" && e.AddressWithheld {
			out = append(out, []said{own("This key was used from a network it had never been used from. The network is not shown.")})
		} else {
			was("This key was used from a network it had never been used from", e.Network)
		}
	case admin.RuleNewClient:
		was("This key was used by a program it had never been used by", e.Client)
	case admin.RuleCanary:
		location = false
		out = append(out, []said{own("Someone used this canary. Nothing legitimate does.")})
	case admin.RuleRetiredSecret:
		location = false
		was("Someone used an old secret of this key", e.Observed)
	default:
		location = false
		out = append(out, []said{own("The rule "), theirs(g.rule), own(" fired.")})
	}

	var from []said
	add := func(parts ...said) {
		if len(from) > 0 {
			from = append(from, own(", "))
		}
		from = append(from, parts...)
	}
	if e.Address != "" {
		add(theirs(e.Address))
	}
	if e.Country != "" {
		add(theirs(e.Country))
	}
	if e.ASN != 0 {
		add(theirs(asText(e.ASN, e.ASOrg)))
	}
	// The sentence already says "from", unless a place comes before the program.
	program := "a program"
	if len(from) > 0 {
		program = "from a program"
	}
	if e.Client == "none" {
		add(own(program + " that did not name itself"))
	} else if e.Client != "" {
		add(own(program+" calling itself "), theirs(e.Client))
	}
	if len(from) > 0 {
		out = append(out, append(append([]said{own("The request came from ")}, from...), own(".")))
	}
	switch {
	case g.rule == admin.RuleCanary:
		out = append(out, []said{own("kman refused it, as it refuses every use of a canary.")})
	case location && e.Detail == "":
		out = append(out, []said{own("kman forwarded it.")})
	case e.Detail != "":
		out = append(out, []said{theirs(sentence(e.Detail)), own(".")})
	}
	return out
}

// raw are the sighting's values as they were recorded.
func (g sighting) raw() [][2]string {
	e := g.evidence
	var out [][2]string
	for _, v := range [][2]string{
		{"Rule", g.rule}, {"Observed", e.Observed}, {"Usual", e.Baseline}, {"Country", e.Country}, {"Network operator", asText(e.ASN, e.ASOrg)},
		{"Client", e.Client}, {"Address", e.Address}, {"Network", e.Network}, {"Usual networks", e.Usual}, {"Detail", e.Detail},
	} {
		if v[1] != "" {
			out = append(out, v)
		}
	}
	return out
}

// --- The timeline ------------------------------------------------------------

// actionWords are the audit log's actions as an incident's timeline says them.
var actionWords = map[string]string{
	"incident.open":         "Incident opened",
	"incident.escalate":     "Incident escalated",
	"incident.acknowledge":  "Acknowledged",
	"incident.resolve":      "Resolved",
	"incident.this_was_me":  "Resolved: it was them",
	"incident.expire":       "Expired",
	"key.disable":           "Disabled the key",
	"key.rotate":            "Rotated the secret",
	"key.revoke":            "Revoked the key",
	"credential.compromise": "Replaced the leaked credential",
	"known_source.create":   "Added a known source",
}

func actionText(action string) string {
	if words, ok := actionWords[action]; ok {
		return words
	}
	return action
}

// resolutionWords says how an incident ended.
func resolutionWords(r string) string { return strings.ReplaceAll(r, "_", " ") }

func incidentBadges(p *incidentPage) []templ.Component {
	badges := []templ.Component{severityBadge(severity(p.detail.Severity)), stateBadge(stateOf(p.detail.Incident))}
	return badges
}

// keyState is how a key stands, as a badge says it.
func keyState(k admin.Key) state {
	if k.Status == admin.KeyActive && k.Expired {
		return stateExpiredKey
	}
	return state(k.Status)
}

func incidentMeta(p *incidentPage) templ.Component {
	parts := []said{own("Incident " + strconv.FormatInt(p.id(), 10) + " · "), theirs(rulesText(p.detail.Rules)),
		own(" · " + counted(p.detail.DetectionCount, "detection") + " · opened "), when(p.detail.OpenedAt)}
	if p.detail.Quiet {
		parts = append(parts, own(" · quiet for over an hour"))
	}
	return prose(parts...)
}

// byWhom says who did something, and when. tail comes between the two.
func byWhom(lead, actor, tail string, at *time.Time) templ.Component {
	parts := []said{own(lead), theirs(actor)}
	if tail != "" {
		parts = append(parts, own(" "+tail))
	}
	if at != nil {
		parts = append(parts, own(", "), when(*at))
	}
	return paragraphOf(append(parts, own("."))...)
}

// onUpstream says where a key's requests go.
func onUpstream(k admin.Key) []said {
	parts := []said{own("on upstream "), theirs(k.Upstream)}
	if k.Credential != "" {
		parts = append(parts, own(", credential "), theirs(k.Credential))
	}
	return parts
}

func replacedCredential(name string, replaced *time.Time) templ.Component {
	parts := []said{own("The credential "), theirs(name), own(" was replaced")}
	if replaced != nil {
		parts = append(parts, own(" "), when(*replaced))
	}
	return paragraphOf(append(parts, own("."))...)
}

func askLeaked(name, upstream string) templ.Component {
	return paragraphOf(own("Only if someone could have read the provider’s own key, not just this one: from kman’s host, from your provider account or from a log. If so, revoke the credential "),
		theirs(name), own(" at "), theirs(upstream), own(", make a new one there, and replace it here."))
}

// closing says how the incident was closed.
func (p *incidentPage) closing() templ.Component {
	if p.detail.Resolution == "expired" {
		return line("Expired: nobody acknowledged it, and nothing fired for a week.")
	}
	return byWhom("Resolved by ", p.detail.ResolvedBy, "as "+resolutionWords(p.detail.Resolution), p.detail.ResolvedAt)
}
