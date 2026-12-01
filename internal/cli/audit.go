package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// exportPage is how many entries audit export asks for at a time.
var exportPage = 1000

func cmdAudit(ctx context.Context, c *call) error {
	if len(c.args) > 0 && c.args[0] == "export" {
		c.name += " export"
		c.args = c.args[1:]
		return auditExport(ctx, c)
	}
	fs := c.flags("audit [--actor name] [--action action] [--limit n] [--before id] [--follow] [--json]\n       kman audit export [--after id]\n\n"+
		"Lists the changes made to this kman, oldest first: when, who (an admin token's name, or system:<what> for kman itself), what, and what it changed. "+
		"With --follow it prints the last few entries and then each new one, until interrupted; --json prints one entry per line with --follow.", true)
	limit := fs.Int("limit", defaultAuditEntries, "how many of the newest entries to list, up to 1000; with --follow, how many to start from")
	actor := fs.String("actor", "", "only this actor's entries, such as owner or system:detect")
	action := fs.String("action", "", "only entries of this action, such as key.rotate")
	before := fs.Int64("before", 0, "list the entries older than this entry id")
	follow := fs.Bool("follow", false, "keep printing new entries until interrupted")
	if _, err := c.parse(fs, 0, 0); err != nil {
		return err
	}
	if *follow && *before != 0 {
		return errors.New("--before lists older entries, so it does not go with --follow")
	}
	cl, l, err := c.connect()
	if err != nil {
		return err
	}
	req := admin.AuditQuery{Latest: true, Limit: *limit, Before: *before, Actor: *actor, Action: *action}
	page, err := cl.Audit(ctx, req)
	if err != nil {
		return c.explain(err, l)
	}
	if *follow {
		return auditFollow(ctx, c, cl, l, req, page)
	}
	if c.json {
		return c.printJSON(page)
	}
	if len(page.Entries) == 0 {
		fmt.Fprintln(c.env.Stdout, "No audit entries match.")
		return nil
	}
	w := tabwriter.NewWriter(c.env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "ID\tTIME\tACTOR\tACTION\tTARGET")
	for _, e := range page.Entries {
		fmt.Fprintln(w, strings.Join(auditFields(e), "\t"))
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if page.More {
		older := fmt.Sprintf("kman audit --before %d", page.Entries[0].ID)
		if *actor != "" {
			older += " --actor " + cleanDashboard(*actor)
		}
		if *action != "" {
			older += " --action " + cleanDashboard(*action)
		}
		fmt.Fprintf(c.env.Stderr, "Older entries: %s, or kman audit export for all of them.\n", older)
	}
	return nil
}

const defaultAuditEntries = 50

// auditFields is an entry as the columns of kman audit. What the server sent is
// cleaned of what a terminal would act on.
func auditFields(e admin.AuditEntry) []string {
	return []string{
		strconv.FormatInt(e.ID, 10), when(&e.Time), cleanDashboard(e.Actor), cleanDashboard(e.Action),
		cleanDashboard(e.TargetKind) + "/" + cleanDashboard(e.TargetID),
	}
}

// auditFollow prints the page just read and then every entry added after it
// that the query's filters pick, by asking kman now and then. Interrupting it,
// which ends ctx, is how it is meant to end; a server that cannot be reached is
// an error.
func auditFollow(ctx context.Context, c *call, cl *client, l login, req admin.AuditQuery, page admin.AuditPage) error {
	enc := json.NewEncoder(c.env.Stdout)
	var last int64
	print := func(entries []admin.AuditEntry) error {
		for _, e := range entries {
			last = e.ID
			if c.json {
				if err := enc.Encode(e); err != nil {
					return err
				}
				continue
			}
			if _, err := fmt.Fprintln(c.env.Stdout, strings.Join(auditFields(e), "  ")); err != nil {
				return err
			}
		}
		return nil
	}
	if err := print(page.Entries); err != nil {
		return err
	}
	every := c.env.FollowEvery
	if every <= 0 {
		every = defaultFollowEvery
	}
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
		for more := true; more; {
			next, err := cl.Audit(ctx, admin.AuditQuery{After: last, Limit: exportPage, Actor: req.Actor, Action: req.Action})
			if ctx.Err() != nil {
				return nil
			}
			if err != nil {
				return c.explain(err, l)
			}
			if err := print(next.Entries); err != nil {
				return err
			}
			more = next.More && len(next.Entries) > 0
		}
	}
}

// auditExport writes every entry after --after as JSON Lines, oldest
// first: one admin API AuditEntry per line.
func auditExport(ctx context.Context, c *call) error {
	fs := c.flags("audit export [--after id]\n\nWrites every audit entry as JSON Lines, oldest first.", true)
	after := fs.Int64("after", 0, "start after this entry id")
	if _, err := c.parse(fs, 0, 0); err != nil {
		return err
	}
	cl, l, err := c.connect()
	if err != nil {
		return err
	}
	enc := json.NewEncoder(c.env.Stdout)
	cursor := *after
	for {
		page, err := cl.Audit(ctx, admin.AuditQuery{After: cursor, Limit: exportPage})
		if err != nil {
			return c.explain(err, l)
		}
		for _, e := range page.Entries {
			if err := enc.Encode(e); err != nil {
				return err
			}
			cursor = e.ID
		}
		if !page.More || len(page.Entries) == 0 {
			return nil
		}
	}
}
