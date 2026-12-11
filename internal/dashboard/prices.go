package dashboard

// Prices on Needs attention (SPEC §13): the models kman refused for want of a
// price, with the command that gives each one, and price data grown old. The
// dashboard shows the commands and sets no price (ADR 0016).

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

const (
	pricesPath = "/ui/prices"
	// unpricedCode is the proxy's refusal of a model it has no price for.
	unpricedCode = admin.RefusedPrice
	// unpricedLookedAt is how many of the newest such refusals are read.
	unpricedLookedAt = 1000
)

// An unpricedModel is a model an upstream has no price for, and the requests
// refused for it.
type unpricedModel struct {
	model    string // "" for names kman does not keep, which are not plain
	upstream string
	refused  int
	keys     []keyOption // that asked for it
	last     time.Time
}

// refusals are the stored refusals of unpriced models, as last read. Finding
// them reads through the stored events, of which a busy install holds many,
// and every open page shows Needs attention: they are read again only once
// there is a newer event than there was, once for all pages.
type refusals struct {
	mu     sync.Mutex
	newest int64 // the newest event's id when they were read
	events []admin.Event
}

// newEventsAtOnce is how many events are read at a time to find those newer
// than the last reading, and newEventPages how many such pages are read before
// the refusals are searched for again among all the events.
const (
	newEventsAtOnce = 500
	newEventPages   = 10
)

func (s *Server) unpricedRefusals(ctx context.Context) ([]admin.Event, error) {
	last, err := s.auth.Events(ctx, admin.EventQuery{Limit: 1})
	if err != nil || len(last.Events) == 0 {
		return nil, err
	}
	s.refusals.mu.Lock()
	defer s.refusals.mu.Unlock()
	newest := last.Events[0].ID
	if s.refusals.newest == newest {
		return s.refusals.events, nil
	}
	if s.refusals.newest != 0 {
		// Only the events newer than the last reading can have added any, and
		// reading them is cheap. Finding the refusals among all the events is
		// not, once there are many.
		fresh, ok, err := s.refusalsSince(ctx, s.refusals.newest)
		if err != nil {
			return nil, err
		}
		if ok {
			s.refusals.newest, s.refusals.events = newest, slices.Concat(fresh, s.refusals.events)[:min(len(fresh)+len(s.refusals.events), unpricedLookedAt)]
			return s.refusals.events, nil
		}
	}
	page, err := s.auth.Events(ctx, admin.EventQuery{Code: unpricedCode, Limit: unpricedLookedAt})
	if err != nil {
		return nil, err
	}
	s.refusals.newest, s.refusals.events = newest, page.Events
	return s.refusals.events, nil
}

// refusalsSince are the refusals of unpriced models among the events newer than
// the one with id since, newest first. It reports false if there are too many
// such events to look through.
func (s *Server) refusalsSince(ctx context.Context, since int64) (found []admin.Event, ok bool, err error) {
	var before int64
	for range newEventPages {
		page, err := s.auth.Events(ctx, admin.EventQuery{Before: before, Limit: newEventsAtOnce})
		if err != nil {
			return nil, false, err
		}
		for _, e := range page.Events {
			if e.ID <= since {
				return found, true, nil
			}
			if e.RefusalCode == unpricedCode {
				found = append(found, e)
			}
		}
		if !page.More {
			return found, true, nil
		}
		before = page.NextBefore
	}
	return nil, false, nil
}

// unpriced are the models refused for want of a price that still have none,
// the one asked for last first.
func (s *Server) unpriced(ctx context.Context, keys []admin.Key, upstreams []admin.Upstream) ([]unpricedModel, error) {
	events, err := s.unpricedRefusals(ctx)
	if err != nil || len(events) == 0 {
		return nil, err
	}
	// An event does not say its upstream; its key does.
	byID := map[string]admin.Upstream{}
	for _, u := range upstreams {
		byID[u.ID] = u
	}
	of := map[string]admin.Upstream{}
	names := map[string]string{}
	for _, k := range keys {
		if u, ok := byID[k.UpstreamID]; ok {
			of[k.ID], names[k.ID] = u, admin.KeyLabel(k.Name, "", k.ID)
		}
	}
	type asked struct{ upstream, model string }
	var out []unpricedModel
	at := map[asked]int{} // into out, -1 for a model that has a price by now
	for _, e := range events {
		u, ok := of[e.KeyID]
		if !ok {
			continue
		}
		a := asked{u.ID, e.Model}
		i, seen := at[a]
		if !seen {
			priced, err := s.priced(ctx, e.Model, u)
			if err != nil {
				return nil, err
			}
			i = -1
			if !priced {
				i = len(out)
				out = append(out, unpricedModel{model: e.Model, upstream: u.Name, last: e.Time})
			}
			at[a] = i
		}
		if i < 0 {
			continue
		}
		m := &out[i]
		m.refused++
		if !slices.ContainsFunc(m.keys, func(k keyOption) bool { return k.id == e.KeyID }) {
			m.keys = append(m.keys, keyOption{e.KeyID, names[e.KeyID]})
		}
	}
	return out, nil
}

// priced says whether the upstream has a price for the model now: an override
// on it or across the install, or a built-in entry of its preset or of none.
func (s *Server) priced(ctx context.Context, model string, u admin.Upstream) (bool, error) {
	if model == "" {
		return false, nil
	}
	list, err := s.auth.ListPrices(ctx, admin.PriceQuery{Model: model})
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(list.Overrides, func(o admin.PriceOverride) bool {
		return o.Model == model && (o.Upstream == "" || o.Upstream == u.Name)
	}) || slices.ContainsFunc(list.Models, func(m admin.PriceModel) bool {
		return m.Model == model && (m.Preset == "" || m.Preset == u.Preset)
	}), nil
}

const unkeptName = "a name kman does not keep"

func unpricedRow(models []unpricedModel) listRow {
	var names []string
	for _, m := range models {
		name := m.model
		if name == "" {
			name = unkeptName
		}
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	return listRow{ID: "prices", Href: pricesPath, Title: counted(len(models), "model"), Sub: strings.Join(names, ", "), Meta: relTime(models[0].last)}
}

// settable says whether a command can name the model: one that begins with a
// dash would be read as a flag.
func (m unpricedModel) settable() bool { return m.model != "" && !strings.HasPrefix(m.model, "-") }

// noPrice says how many models have none.
func noPrice(n int) string {
	if n == 1 {
		return "1 model has no price"
	}
	return counted(n, "model") + " have no price"
}

// keyList names keys in a sentence, each leading to its page.
func keyList(keys []keyOption) templ.Component {
	var parts []templ.Component
	for i, k := range keys {
		if i > 0 {
			parts = append(parts, prose(own(", ")))
		}
		parts = append(parts, keyLink(k))
	}
	return templ.Join(parts...)
}

func staleTitle(p admin.PriceDataStatus) string {
	return "Price data is " + counted(p.AgeDays, "day") + " old"
}
