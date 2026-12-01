package dashboard

// The words of a key's page.

import (
	"slices"
	"strconv"
	"strings"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// What the templates call the admin API's types: a template names no import of
// the module's, which the releasing guide would have to list.
type (
	placeSeen   = admin.Place
	sourceMatch = admin.SourceMatch
)

func keyBadges(p *keyPage) []templ.Component {
	if p.canary != nil {
		return []templ.Component{stateBadge(state(p.canary.State))}
	}
	badges := []templ.Component{stateBadge(p.state())}
	if len(p.risks()) > 0 {
		badges = append(badges, stateBadge(stateAtRisk))
	}
	return badges
}

// keyMeta is the line under a key's name: what it is, where it forwards to and
// when it was last seen.
func keyMeta(p *keyPage) templ.Component {
	parts := []said{own("Key id " + p.key.ID)}
	if p.key.Upstream != "" {
		parts = append(parts, own(" · "))
		parts = append(parts, onUpstream(p.key)...)
	}
	if c := p.canary; c != nil {
		// A canary's use is recorded on the canary at once, ahead of its events.
		if c.LastFiredAt == nil {
			return prose(append(parts, own(" · never used"))...)
		}
		return prose(append(parts, own(" · last used "), when(*c.LastFiredAt))...)
	}
	seen := p.key.LastSeen
	if seen == nil {
		return prose(append(parts, own(" · never used"))...)
	}
	parts = append(parts, own(" · last seen "), when(seen.At))
	var from []string
	if seen.Country != "" {
		from = append(from, seen.Country)
	}
	if seen.ASN != "" {
		from = append(from, asLabel(seen.ASN, seen.ASOrg))
	}
	if seen.Client != "" {
		from = append(from, seen.Client)
	}
	if len(from) > 0 {
		parts = append(parts, own(" from "), theirs(strings.Join(from, ", ")))
	}
	return prose(parts...)
}

// riskAdvice says what each reason to be at risk means for a leak.
var riskAdvice = map[string]string{
	admin.RiskOpenToEveryAddress: "whoever has the key can use it from anywhere",
	admin.RiskNoSpendCap:         "nothing stops what it spends",
	admin.RiskNearSpendCap:       "requests past the cap are refused",
	admin.RiskExpiringSoon:       "its apps will be refused from then on",
}

// The kinds of place, as the page groups them.
var placeKinds = []struct{ kind, title, column string }{
	{"country", "Countries", "Country"},
	{"asn", "Network operators", "Network operator"},
	{"network", "Networks", "Network"},
	{"client", "Programs", "Program"},
}

// shownPlaces bounds the places of one kind a page lists, the most recently seen
// first; a leaked key may have thousands.
const shownPlaces = 8

func (p *keyPage) placesOf(kind string) (shown []admin.Place, more int) {
	for _, place := range p.places.Places {
		if place.Kind != kind {
			continue
		}
		if len(shown) < shownPlaces {
			shown = append(shown, place)
		} else {
			more++
		}
	}
	return shown, more
}

func placeName(p admin.Place) said {
	switch {
	case p.Other:
		return own("Every place past the first 1,000")
	case p.Kind == "asn":
		return theirs(asLabel(p.Value, p.Label))
	}
	return theirs(p.Value)
}

// shownCallers bounds the callers a page lists, the most recently seen first.
const shownCallers = 10

func callers(p *keyPage) []admin.KeyCaller {
	return p.callers.Callers[:min(len(p.callers.Callers), shownCallers)]
}

// callerFrom is where a caller called from.
func callerFrom(c admin.KeyCaller) string {
	var parts []string
	if c.Country != "" {
		parts = append(parts, c.Country)
	}
	if c.ASN != "" {
		parts = append(parts, asLabel(c.ASN, c.ASOrg))
	}
	return strings.Join(parts, " · ")
}

// sourceKinds words a known source's kind.
var sourceKinds = map[string]string{"cidr": "network", "country": "country", "asn": "network operator", "client": "program"}

func sourceWhat(k admin.KnownSource) string {
	value := k.Value
	if k.Kind == "asn" {
		value = "AS" + value
	}
	kind, ok := sourceKinds[k.Kind]
	if !ok {
		kind = k.Kind
	}
	return kind + " " + value
}

func sourceScope(k admin.KnownSource) string {
	if k.Scope == "" {
		return "Every key"
	}
	return "This key"
}

// graceWords words a grace period.
func graceWords(seconds int64) string {
	i := slices.IndexFunc(graceChoices, func(g graceChoice) bool { return g.seconds == seconds })
	switch {
	case i >= 0:
		return graceChoices[i].words
	case seconds%(24*3600) == 0:
		return counted(seconds/(24*3600), "day")
	case seconds%3600 == 0:
		return counted(seconds/3600, "hour")
	case seconds%60 == 0:
		return counted(seconds/60, "minute")
	}
	return counted(seconds, "second")
}

// oldSecret says what became of the secret a rotation replaced.
func oldSecret(p *keyPage, r admin.KeyRotation) []said {
	var parts []said
	switch {
	case r.GraceSeconds == 0:
		parts = []said{own("Stopped working at once.")}
	case r.OldSecretUntil.After(p.now):
		parts = []said{own("Stops working "), when(r.OldSecretUntil), own(" (grace period " + graceWords(r.GraceSeconds) + ").")}
	default:
		parts = []said{own("Stopped working "), when(r.OldSecretUntil), own(" (grace period " + graceWords(r.GraceSeconds) + ").")}
	}
	if r.OldSecretKeptUntil.After(p.now) {
		parts = append(parts, own(" kman keeps its hash, to recognise it, and forgets it "), when(r.OldSecretKeptUntil), own("."))
	}
	return parts
}

func incidentWord(id int64) string { return "Incident " + strconv.FormatInt(id, 10) }
