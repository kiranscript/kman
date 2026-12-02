package dashboard

import (
	"context"
	"fmt"
	"time"
)

// clockKey carries the server's clock to the templates.
type clockKey struct{}

func withClock(ctx context.Context, now func() time.Time) context.Context {
	return context.WithValue(ctx, clockKey{}, now)
}

func clock(ctx context.Context) time.Time {
	if now, ok := ctx.Value(clockKey{}).(func() time.Time); ok {
		return now()
	}
	return time.Time{}
}

// relative says how long before or after now t is. The page's script keeps the
// words current by the same rule (static/kman.js).
func relative(now, t time.Time) string {
	d := now.Sub(t)
	ahead := d < 0
	if ahead {
		d = -d
	}
	var n int
	var unit string
	switch {
	case d < 45*time.Second:
		return "just now"
	case d < time.Hour:
		n, unit = max(1, int(d/time.Minute)), "min"
	case d < 48*time.Hour:
		n, unit = int(d/time.Hour), "h"
	case d < 60*24*time.Hour:
		n, unit = int(d/(24*time.Hour)), "days"
	default:
		return t.UTC().Format("2 Jan 2006")
	}
	if ahead {
		return fmt.Sprintf("in %d %s", n, unit)
	}
	return fmt.Sprintf("%d %s ago", n, unit)
}

// exactTime is a time in full. The page's script rewrites it in the operator's
// own time zone.
func exactTime(t time.Time) string { return t.UTC().Format("2 Jan 2006, 15:04:05 UTC") }
