package dashboard

import (
	"html"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// An id means nothing to anyone: a canary with no name is called by where it was
// planted wherever it is named (#215).
func TestACanaryWithNoNameIsCalledByWhereItWasPlanted(t *testing.T) {
	d := serveDashboard(t)
	const place = "the deploy repo’s .env"
	c := d.canary("", place)
	id := c.Canary.ID
	d.useCanary(id, store.Evidence{Client: "curl/8", Detail: "Planted: " + place})
	d.events(store.EventRow{Time: time.Now(), Kind: "blocked", KeyID: id, Client: "curl/8", Status: 401, BlockedCode: "invalid_key"})
	o := d.operator()
	has := func(path string, want ...string) string {
		t.Helper()
		body := o.get(path).body
		said := html.UnescapeString(body)
		for _, w := range want {
			if !strings.Contains(said, w) {
				t.Errorf("%s lacks %q:\n%s", path, w, readable(body))
			}
		}
		return body
	}
	named := func(path, body string, element *regexp.Regexp) {
		t.Helper()
		var found []string
		for _, m := range element.FindAllStringSubmatch(body, -1) {
			found = append(found, readable(m[1]))
		}
		if !slices.Contains(found, place) {
			t.Errorf("%s names nothing %q: %q", path, place, found)
		}
	}
	heading := regexp.MustCompile(`(?s)<h1>(.*?)</h1>`)
	anchor := regexp.MustCompile(`(?s)<a\s[^>]*>(.*?)</a>`)

	// The list's row, the next step and the incident's heading and title.
	front := has("/ui/")
	checkReads(t, front, place+": canary used.")
	if got := rows(front); !slices.ContainsFunc(got, func(row string) bool {
		return strings.HasPrefix(row, "incident-1: Unread: "+place) && !strings.Contains(row, id) && strings.Count(row, place) == 1
	}) {
		t.Errorf("the list's row: %q", got)
	}
	named("/ui/incidents/1", has("/ui/incidents/1", "<title>Incident 1: "+place+" · kman</title>"), heading)
	named(canariesPath, has(canariesPath), anchor)
	// Its own page, and revoking it, which is still confirmed by typing the id.
	named("/ui/keys/"+id, has("/ui/keys/"+id, "<title>Key "+place+" · kman</title>"), heading)
	has("/ui/keys/"+id+"/revoke", "Revoke the canary planted at "+place+"?", `data-confirm-name="`+id+`"`)
	has("/ui/keys/"+id+"/reset", "Arm the canary planted at "+place+" again?")
	// The feed's row and its filter, and the audit log.
	named("/ui/feed", has("/ui/feed", place+" ("+id+", canary)</option>"), anchor)
	named("/ui/audit", has("/ui/audit"), anchor)
	if got := act(t, o, "/ui/keys/"+id+"/revoke", "confirm_name", id); got.status != 200 {
		t.Errorf("revoking, typing the id: %d %s", got.status, readable(got.body))
	}
	named("/ui/audit", has("/ui/audit"), anchor)
}
