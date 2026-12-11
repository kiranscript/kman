package dashboard

// What the feed marks, and why: a request that used a canary key, one that
// looks like what an unresolved incident saw, and one kman refused. An event
// carries none of this, so it is worked out from the canaries and the
// unresolved incidents, by the terminal client's rules (tui/src/requests.ts).

import (
	"context"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// A mark says why a request is worth a look.
type mark struct {
	tone string // critical or warn
	why  string
	path string // the incident's page, or the key's; "" for neither
}

// markSources is what marks are worked out from.
type markSources struct {
	canaries  map[string]bool                 // key ids
	incidents map[string]admin.Incident       // the unresolved ones, by key id
	details   map[string]admin.IncidentDetail // what each of those saw, by key id
}

// readMarkSources reads the canaries and the unresolved incidents. What an
// incident saw is read again only once it has changed since last, so that busy
// traffic reads nothing twice.
func (s *Server) readMarkSources(ctx context.Context, last markSources) (markSources, error) {
	m := markSources{canaries: map[string]bool{}, incidents: map[string]admin.Incident{}, details: map[string]admin.IncidentDetail{}}
	canaries, err := s.auth.ListCanaries(ctx)
	if err != nil {
		return m, err
	}
	for _, c := range canaries.Canaries {
		m.canaries[c.ID] = true
	}
	open, err := s.openIncidents(ctx)
	if err != nil {
		return m, err
	}
	for _, i := range open {
		m.incidents[i.KeyID] = i
		if was, ok := last.details[i.KeyID]; ok && sameFirings(was.Incident, i) {
			m.details[i.KeyID] = was
			continue
		}
		d, err := s.auth.GetIncident(ctx, admin.IncidentRef{ID: i.ID})
		if err != nil {
			return m, err
		}
		m.details[i.KeyID] = d
	}
	return m, nil
}

// sameFirings says that nothing has fired between two readings of an incident.
func sameFirings(a, b admin.Incident) bool {
	return a.ID == b.ID && a.DetectionCount == b.DetectionCount && a.LastFiredAt.Equal(b.LastFiredAt)
}

// of is why a request is marked, and nil for one that is not.
func (m markSources) of(e admin.Event) *mark {
	incident, open := m.incidents[e.KeyID]
	open = open && e.KeyID != ""
	// A canary's incident says so too.
	if e.KeyID != "" && (m.canaries[e.KeyID] || (open && slices.Contains(incident.Rules, admin.RuleCanary))) {
		if open {
			return &mark{"critical", "Used a canary key: incident " + strconv.FormatInt(incident.ID, 10), incidentPath(incident.ID)}
		}
		return &mark{"critical", "Used a canary key", keyPath(e.KeyID)}
	}
	// A request from before the incident opened is not part of it, however
	// alike. The store keeps times to the millisecond.
	if open && !e.Time.Truncate(time.Millisecond).Before(incident.OpenedAt) {
		var rules []string
		for _, d := range m.details[e.KeyID].Detections {
			if !slices.Contains(rules, d.Rule) && looksLike(e, d) {
				rules = append(rules, d.Rule)
			}
		}
		if len(rules) > 0 {
			words := make([]string, len(rules))
			for i, r := range rules {
				words[i] = ruleText(r)
			}
			return &mark{"critical", "Like incident " + strconv.FormatInt(incident.ID, 10) + ": " + strings.Join(words, ", "), incidentPath(incident.ID)}
		}
	}
	switch {
	case e.UnidentifiedKey || e.KeyID == "":
		why := "No key kman knows"
		if e.RefusalCode != "" {
			why += ": " + lower1(refusalText(e.RefusalCode))
		}
		return &mark{tone: "warn", why: why}
	case e.Kind == admin.EventRefused:
		why := "Refused"
		if e.RefusalCode != "" {
			why += ": " + lower1(refusalText(e.RefusalCode))
		}
		return &mark{"warn", why, keyPath(e.KeyID)}
	}
	return nil
}

// looksLike says whether a request looks like what a detection saw: every one
// of country, network operator and client that it recorded is the request's,
// what was new among them. A new network needs the network too, which can only
// be told while addresses are shown. A detection that recorded a client and no
// place counts only for a new client: on its own, an app's own name for itself
// says too little.
func looksLike(e admin.Event, d admin.IncidentDetection) bool {
	seen := d.Evidence
	switch {
	case seen.Country != "" && seen.Country != e.Country,
		seen.ASN != 0 && seen.ASN != e.ASN,
		seen.Client != "" && seen.Client != e.Client,
		d.Rule == admin.RuleNewCountry && seen.Country == "",
		d.Rule == admin.RuleNewASN && seen.ASN == 0,
		d.Rule == admin.RuleNewClient && seen.Client == "":
		return false
	case d.Rule == admin.RuleRetiredSecret:
		return e.Kind == admin.EventRefused && e.RefusalCode == "invalid_key"
	case d.Rule == admin.RuleNewNetwork:
		return inNetwork(e.ClientAddress, seen.Network)
	case seen.Country == "" && seen.ASN == 0:
		return d.Rule == admin.RuleNewClient
	}
	return true
}

func inNetwork(address, network string) bool {
	a, err := netip.ParseAddr(address)
	if err != nil {
		return false
	}
	n, err := netip.ParsePrefix(network)
	return err == nil && n.Contains(a.WithZone("").Unmap())
}

// refusalWords are the proxy's error codes (SPEC §6) in plain words.
var refusalWords = map[string]string{
	"invalid_key":          "Not a valid kman key",
	"key_expired":          "The key has expired",
	"key_revoked":          "The key is revoked",
	"key_disabled":         "The key is disabled",
	"path_not_allowed":     "The key may not use this method and path",
	"model_not_allowed":    "The key may not use this model",
	"address_not_allowed":  "The key may not be used from this address",
	"unmetered_request":    "kman cannot meter this request, and the key allows no other kind",
	"unknown_model_price":  "kman has no price for this model",
	"spend_cap_reached":    "The request would take the key over its spend cap",
	"request_too_large":    "The request is over the size limit",
	"rate_limited":         "The key is over its rate limit",
	"upstream_unavailable": "The upstream did not answer",
	"store_unavailable":    "kman could not record the spend",
}

// refusalText is a code in words; one kman learns later goes by its own name.
func refusalText(code string) string {
	if words, ok := refusalWords[code]; ok {
		return words
	}
	return code
}

// lower1 is s with its first letter in lower case, but for kman's own name.
func lower1(s string) string {
	if s == "" || strings.HasPrefix(s, "kman") {
		return s
	}
	return strings.ToLower(s[:1]) + s[1:]
}
