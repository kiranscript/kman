package dashboard

import (
	"context"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

// Demo makes a dashboard the one of kman demo.
type Demo struct {
	// ConfigDir is the throwaway install's config directory. Every command a page
	// shows names it, so that one copied to a terminal reaches the demo and never
	// an install of the reader's.
	ConfigDir string
}

// demoKey carries the demo, if this is one, to the templates.
type demoKey struct{}

func withDemo(ctx context.Context, d *Demo) context.Context {
	if d == nil {
		return ctx
	}
	return context.WithValue(ctx, demoKey{}, d)
}

func demoOf(ctx context.Context) *Demo {
	d, _ := ctx.Value(demoKey{}).(*Demo)
	return d
}

// demoWords is a command as the demo shows it. The demo's install is not the
// default one, so a command copied from a page of it must say which it means: it
// would otherwise reach whatever kman the reader runs.
func demoWords(ctx context.Context, words []string) []string {
	d := demoOf(ctx)
	if d == nil || len(words) == 0 || words[0] != "kman" {
		return words
	}
	return append(append([]string(nil), words...), "--config-dir", d.ConfigDir)
}

// A guide leads the demo's operator to the first thing to look at.
type guide struct {
	incident int64
	from     string // where the decoy key was used from
}

// demoGuide is the demo's first step: the decoy key's incident, until the
// operator opens an incident. Nothing else has one.
func (s *Server) demoGuide(ctx context.Context, a attention) *guide {
	if s.demo == nil || s.demoOpened.Load() {
		return nil
	}
	for _, i := range a.open {
		if _, canary := a.planted[i.KeyID]; !canary {
			continue
		}
		detail, err := s.auth.GetIncident(ctx, admin.IncidentRef{ID: i.ID})
		if err != nil || len(detail.Detections) == 0 {
			continue
		}
		e := detail.Detections[0].Evidence
		var parts []string
		for _, p := range []string{e.Address, e.Country, asText(e.ASN, e.ASOrg)} {
			if p != "" {
				parts = append(parts, p)
			}
		}
		if len(parts) == 0 {
			parts = append(parts, "an address kman did not record")
		}
		return &guide{incident: i.ID, from: strings.Join(parts, ", ")}
	}
	return nil
}
