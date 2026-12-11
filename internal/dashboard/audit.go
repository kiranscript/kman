package dashboard

// The audit log: every change made to this kman, who made it and what it
// changed (ADR 0004).

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// auditPageSize is how many entries a page of the log begins with.
const auditPageSize = 100

// An auditFilter is what a page of the log shows, as its address says.
type auditFilter struct {
	actor, action string
	before        int64 // the entries older than this one; 0 for the newest
}

// systemActor begins the name of kman's own actors, such as system:detect,
// whose colon no address takes: their pages are under /system/.
const systemActor = "system:"

// actorPath is the part of a page's address that picks an actor, and "" for an
// actor no address can hold.
func actorPath(actor string) string {
	if what, system := strings.CutPrefix(actor, systemActor); system {
		if isPathWord(what) {
			return "/system/" + what
		}
	} else if isPathWord(actor) {
		return "/actor/" + actor
	}
	return ""
}

// path is the page's address. It holds only values that an address takes.
func (f auditFilter) path() string {
	path := auditPath + actorPath(f.actor)
	if isPathWord(f.action) {
		path += "/action/" + f.action
	}
	if f.before > 0 {
		path += "/before/" + strconv.FormatInt(f.before, 10)
	}
	return path
}

func parseAuditPath(path string) (auditFilter, bool) {
	got, ok := pathPairs(path, auditPath, "actor", "system", "action", "before")
	if !ok || (got["actor"] != "" && got["system"] != "") {
		return auditFilter{}, false
	}
	f := auditFilter{actor: got["actor"], action: got["action"]}
	if got["system"] != "" {
		f.actor = systemActor + got["system"]
	}
	if before := got["before"]; before != "" {
		n, err := strconv.ParseInt(before, 10, 64)
		if err != nil || n < 1 {
			return auditFilter{}, false
		}
		f.before = n
	}
	return f, true
}

// chosenAuditFilter is what the filter form asks for.
func chosenAuditFilter(query url.Values) auditFilter {
	var f auditFilter
	if actor := query.Get("actor"); actorPath(actor) != "" {
		f.actor = actor
	}
	if action := query.Get("action"); isPathWord(action) {
		f.action = action
	}
	return f
}

func (f auditFilter) query() admin.AuditQuery {
	return admin.AuditQuery{Latest: true, Limit: auditPageSize, Before: f.before, Actor: f.actor, Action: f.action}
}

// command lists on a terminal what the page shows.
func (f auditFilter) command() []string {
	if f.before > 0 {
		return cmdAuditBefore(f.before, auditPageSize, f.actor, f.action)
	}
	return cmdFollowAudit(f.actor, f.action)
}

type auditPage struct {
	filter auditFilter
	names  admin.AuditNames
	lines  []auditLine // newest first
	more   bool
}

// An auditLine is one entry as a row shows it.
type auditLine struct {
	admin.AuditEntry
	target auditTarget
}

// An auditTarget is what an entry changed.
type auditTarget struct {
	kind string // in words
	name string // what it is called, or its id
	id   string // shown under the name when the two differ
	path string // its page, when it has one
}

func (s *Server) auditView(r *http.Request) (view, error) {
	if r.URL.Path == auditPath && r.URL.RawQuery != "" {
		path := chosenAuditFilter(r.URL.Query()).path()
		v, err := s.auditAt(r.Context(), path)
		v.push = path
		return v, err
	}
	return s.auditAt(r.Context(), r.URL.Path)
}

func (s *Server) auditAt(ctx context.Context, path string) (view, error) {
	filter, ok := parseAuditPath(path)
	if !ok {
		return notFoundView(), nil
	}
	p := auditPage{filter: filter}
	var err error
	if p.names, err = s.auth.AuditNames(ctx); err != nil {
		return view{}, err
	}
	page, err := s.auth.Audit(ctx, filter.query())
	if err != nil {
		return view{}, err
	}
	p.more = page.More
	if p.lines, err = s.auditLines(ctx, page.Entries); err != nil {
		return view{}, err
	}
	return view{title: "Audit log", pane: auditPane(p)}, nil
}

// auditLines are the entries as rows, newest first.
func (s *Server) auditLines(ctx context.Context, entries []admin.AuditEntry) ([]auditLine, error) {
	if len(entries) == 0 {
		return nil, nil
	}
	targets, err := s.readTargets(ctx)
	if err != nil {
		return nil, err
	}
	lines := make([]auditLine, 0, len(entries))
	for _, e := range slices.Backward(entries) {
		lines = append(lines, auditLine{e, targets.of(e)})
	}
	return lines, nil
}

// targets is what the entries of a log can be about, as it stands now.
type targets struct {
	keys, canaries map[string]string // id to name; a canary's is its label
	upstreams      map[string]string // id to name
	credentials    map[string]admin.Credential
}

func (s *Server) readTargets(ctx context.Context) (targets, error) {
	t := targets{map[string]string{}, map[string]string{}, map[string]string{}, map[string]admin.Credential{}}
	keys, err := s.auth.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return t, err
	}
	for _, k := range keys.Keys {
		t.keys[k.ID] = k.Name
	}
	canaries, err := s.auth.ListCanaries(ctx)
	if err != nil {
		return t, err
	}
	for _, c := range canaries.Canaries {
		t.canaries[c.ID] = c.Label()
	}
	upstreams, err := s.auth.ListUpstreams(ctx)
	if err != nil {
		return t, err
	}
	for _, u := range upstreams.Upstreams {
		t.upstreams[u.ID] = u.Name
		for _, c := range u.Credentials {
			c.Upstream = u.Name
			t.credentials[c.ID] = c
		}
	}
	return t, nil
}

var targetKinds = map[string]string{
	"admin_token": "admin token", "alert_channel": "alert channel", "canary": "canary", "credential": "credential",
	"data_key": "data key", "incident": "incident", "key": "key", "known_source": "known source",
	"price_override": "price", "setting": "setting", "store": "this install", "upstream": "upstream",
}

// of is what an entry changed, with a link to its page when it still has one.
func (t targets) of(e admin.AuditEntry) auditTarget {
	out := auditTarget{kind: targetKinds[e.TargetKind], name: e.TargetID, id: e.TargetID}
	if out.kind == "" {
		out.kind = e.TargetKind
	}
	// What is gone is called what the entry calls it.
	called := func(name string) {
		if name == "" {
			name = recordedName(e)
		}
		if name != "" {
			out.name = name
		}
	}
	switch e.TargetKind {
	case "key":
		name, here := t.keys[e.TargetID]
		// A key command, such as revoke, can be done to a canary.
		if !here {
			name, here = t.canaries[e.TargetID]
		}
		called(name)
		if here {
			out.path = keyPath(e.TargetID)
		}
	case "canary":
		name, here := t.canaries[e.TargetID]
		called(name)
		if here {
			out.path = keyPath(e.TargetID)
		}
	case "upstream":
		name, here := t.upstreams[e.TargetID]
		called(name)
		if here {
			out.path = upstreamPath(name, e.TargetID)
		}
	case "credential":
		c, here := t.credentials[e.TargetID]
		called(c.Name)
		if here {
			out.path = upstreamPath(c.Upstream, c.UpstreamID)
		}
	case "incident":
		// "incident 3" is what it is called, and what its link says.
		if id, err := strconv.ParseInt(e.TargetID, 10, 64); err == nil && id > 0 {
			out = auditTarget{name: "incident " + e.TargetID, id: "incident " + e.TargetID, path: incidentPath(id)}
		}
	case "store":
		out.name, out.id = "", ""
	case "alert_channel":
		called("")
	case "setting", "admin_token", "price_override", "data_key", "known_source":
	}
	if out.name == out.id {
		out.id = ""
	}
	return out
}

// recordedName is the name an entry recorded of what it changed.
func recordedName(e admin.AuditEntry) string {
	for _, raw := range []json.RawMessage{e.After, e.Before} {
		var named struct {
			Name string `json:"name"`
		}
		if json.Unmarshal(raw, &named) == nil && named.Name != "" {
			return named.Name
		}
	}
	return ""
}

// A key's page, and an upstream's. A key id is kman's own; a name that no
// address takes has no page to lead to.
func keyPath(id string) string {
	if !isPathWord(id) {
		return ""
	}
	return "/ui/keys/" + id
}

// upstreamPath is an upstream's page: by its name, or by its id where the name
// cannot be part of an address, as one that is the form's own.
func upstreamPath(name, id string) string {
	ref := name
	if ref == "new" || !isPathWord(ref) {
		ref = id
	}
	if !isPathWord(ref) {
		return ""
	}
	return "/ui/upstreams/" + ref
}

// auditWords are every action of the audit log in plain words, on its own page,
// where nothing else says what was done to. One kman learns later
// goes by its own name.
var auditWords = map[string]string{
	"admin_token.create": "Created an admin token", "admin_token.rotate": "Gave an admin token a new secret", "admin_token.revoke": "Revoked an admin token",
	"alert_channel.create": "Added an alert channel", "alert_channel.delete": "Removed an alert channel",
	"backup.create": "Made a backup",
	"canary.create": "Created a canary", "canary.reset": "Armed a canary again", "canary.update": "Changed a canary",
	"credential.create": "Added a credential", "credential.update": "Changed a credential", "credential.delete": "Removed a credential",
	"credential.compromise": "Replaced a leaked credential",
	"dashboard.login_link":  "Made a dashboard sign-in link", "dashboard.sign_in": "Signed in to the dashboard", "dashboard.sign_out": "Signed out of the dashboard",
	"data.prune": "Deleted old data", "data.restore": "Restored a backup", "data_key.rekey": "Sealed the data under a new master key",
	"incident.open": "Opened an incident", "incident.escalate": "Escalated an incident", "incident.expire": "Closed a quiet incident",
	"incident.acknowledge": "Acknowledged an incident", "incident.resolve": "Resolved an incident", "incident.this_was_me": "Answered “this was me”",
	"key.create": "Created a key", "key.update": "Changed a key", "key.rotate": "Rotated a key", "key.disable": "Disabled a key",
	"key.enable": "Enabled a key", "key.revoke": "Revoked a key",
	"known_source.create": "Added a known source", "known_source.delete": "Removed a known source",
	"price_override.set": "Set a price", "price_override.delete": "Removed a price",
	"settings.set":    "Changed a setting",
	"upstream.create": "Added an upstream", "upstream.update": "Changed an upstream", "upstream.sync": "Updated an upstream from its preset",
	"upstream.delete": "Removed an upstream",
}

// A fieldChange is one field an entry changed. before and after are "" where
// the entry records none.
type fieldChange struct {
	field, before, after string
}

// changes are the fields an entry records as changed, by name. An entry that
// records only what there was after, or before, lists all of it.
func changes(e admin.AuditEntry) []fieldChange {
	before, wasObject := object(e.Before)
	after, isObject := object(e.After)
	if (len(e.Before) > 0 && !wasObject) || (len(e.After) > 0 && !isObject) {
		return []fieldChange{{field: "value", before: shownValue(e.Before), after: shownValue(e.After)}}
	}
	both := len(e.Before) > 0 && len(e.After) > 0
	fields := slices.Sorted(maps.Keys(before))
	for field := range after {
		if _, ok := before[field]; !ok {
			fields = append(fields, field)
		}
	}
	slices.Sort(fields)
	var out []fieldChange
	for _, field := range fields {
		// When it was last changed is the entry's own time.
		if both && (bytes.Equal(before[field], after[field]) || field == "updated_at") {
			continue
		}
		out = append(out, fieldChange{field, shownValue(before[field]), shownValue(after[field])})
	}
	return out
}

func object(raw json.RawMessage) (map[string]json.RawMessage, bool) {
	var m map[string]json.RawMessage
	return m, json.Unmarshal(raw, &m) == nil
}

// shownValue is a recorded value as text: a string as it was written, anything
// else as JSON.
func shownValue(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return string(raw)
	}
	if text, ok := value.(string); ok {
		if text == "" {
			return `""`
		}
		return text
	}
	var out strings.Builder
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return string(raw)
	}
	return strings.TrimSuffix(out.String(), "\n")
}

func auditRow(l auditLine) tableRow {
	return tableRow{id: strconv.FormatInt(l.ID, 10), content: auditEntryRow(l)}
}

func (p auditPage) table() tableView {
	t := tableView{
		kind: "audit", caption: "Audit entries, newest first", columns: []string{"When", "Who", "What", "Changed", "Details"},
		empty: empty{icon: iconAudit, title: "No entry matches", text: "Nothing in the log is by this actor and of this action. Show everything to see the rest."},
		end:   auditEnd(p),

		running: "New entries appear at the top as they are made.",
		trimmed: "Showing the newest " + strconv.Itoa(keptEntries) + " entries. Older ones are linked under the table.",
	}
	if p.filter.before == 0 {
		t.stream = p.filter.path()
	}
	for _, l := range p.lines {
		t.rows = append(t.rows, auditEntryRow(l))
	}
	return t
}

// olderPath leads to the entries before the oldest the page shows.
func (p auditPage) olderPath() string {
	older := p.filter
	older.before = 0
	if len(p.lines) > 0 {
		older.before = p.lines[len(p.lines)-1].ID
	}
	return older.path()
}

func (p auditPage) olderBase() string {
	f := p.filter
	f.before = 0
	return f.path() + "/before/"
}

// auditLive keeps an open page of the newest entries current: the entries as
// they are, and then each one as it is made.
func (s *Server) auditLive(ctx context.Context, path string) ([]update, <-chan []update, error) {
	filter, ok := parseAuditPath(path)
	if !ok || filter.before != 0 {
		return nil, nil, nil
	}
	// Watching starts before the first reading, so that nothing is missed
	// between them.
	changed, err := s.auth.WatchChanges(ctx)
	if err != nil {
		return nil, nil, err
	}
	page, err := s.auth.Audit(ctx, filter.query())
	if err != nil {
		return nil, nil, err
	}
	var last int64
	rows := func(entries []admin.AuditEntry, reset bool) (update, error) {
		lines, err := s.auditLines(ctx, entries)
		if err != nil {
			return update{}, err
		}
		drawn := make([]tableRow, len(lines))
		for i, l := range lines {
			drawn[i] = auditRow(l)
		}
		if len(entries) > 0 {
			last = entries[len(entries)-1].ID
		}
		return rowsUpdate(ctx, path, reset, drawn)
	}
	now, err := rows(page.Entries, true)
	if err != nil {
		return nil, nil, err
	}
	updates := make(chan []update)
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-changed:
			}
			for more := true; more; {
				next, err := s.auth.Audit(ctx, admin.AuditQuery{After: last, Limit: keptEntries, Actor: filter.actor, Action: filter.action})
				var u update
				if err == nil && len(next.Entries) > 0 {
					u, err = rows(next.Entries, false)
				}
				if err != nil {
					if ctx.Err() == nil {
						s.log.Error("dashboard live update failed", "route", streamPath)
					}
					break
				}
				more = next.More && len(next.Entries) > 0
				if len(next.Entries) == 0 {
					break
				}
				select {
				case updates <- []update{u}:
				case <-ctx.Done():
					return
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(rereadAfter):
			}
		}
	}()
	return []update{now}, updates, nil
}

// offered are the values a filter offers: those an address can hold, and the
// one chosen even if the log holds none of it.
func offered(all []string, chosen string, address func(string) string) []string {
	var out []string
	for _, v := range all {
		if address(v) != "" {
			out = append(out, v)
		}
	}
	if chosen != "" && !slices.Contains(out, chosen) {
		out = append(out, chosen)
	}
	return out
}

func actionOption(action string) string {
	if isPathWord(action) {
		return "/action/" + action
	}
	return ""
}

func actionLabel(action string) string {
	if words, ok := auditWords[action]; ok {
		return words + " (" + action + ")"
	}
	return visible(action)
}

func (p auditPage) newestPath() string {
	f := p.filter
	f.before = 0
	return f.path()
}
