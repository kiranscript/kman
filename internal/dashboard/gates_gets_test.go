package dashboard

// GET never changes anything, with the ids of an install that has some: the
// route table gate reaches a path under a prefix route only at "missing".

import (
	"context"
	"net/url"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func TestGetsOfRealIdsChangeNothing(t *testing.T) {
	d := serveDashboard(t)
	pages := unreadablePages(d)
	key := d.read(pages[4][len("/ui/keys/"):])
	canary := pages[6][len("/ui/keys/"):]
	incident, upstream := pages[1][len("/ui/incidents/"):], "openai"
	sources, err := d.svc.ListKnownSources(d.asOwner(t.Context()), admin.KnownSourceQuery{})
	if err != nil || len(sources.KnownSources) == 0 {
		t.Fatalf("the known sources: %v, %v", sources, err)
	}
	credential := upstream + "-prod"
	paths := append(pages,
		sourcePath(sources.KnownSources[0].ID), "/ui/upstreams/"+upstream+"/"+credential, "/ui/upstreams/"+upstream+"/"+credential+"/compromise",
		"/ui/keys/"+key.ID+"/edit?step=review",
		"/ui/feed/key/"+key.ID, "/ui/feed/outcome/refused", "/ui/feed/key/"+key.ID+"/outcome/forwarded", "/ui/feed/key/"+canary,
		"/ui/audit/actor/owner", "/ui/audit/system/detect", "/ui/audit/action/key.create", "/ui/audit/actor/owner/action/key.create/before/2",
		"/ui/audit/before/3", "/ui/audit?actor=owner&action=key.create")
	for action, a := range keyActions {
		paths = append(paths, "/ui/keys/"+key.ID+"/"+action, "/ui/keys/"+canary+"/"+action)
		for _, option := range a.options {
			paths = append(paths, "/ui/keys/"+key.ID+"/"+action+"/"+option)
		}
	}
	added := d.channel("ops", "")
	paths = append(paths, newChannelPath, channelPath(added.ID, testAction), channelPath(added.ID, removeAction))
	for action := range incidentActions {
		paths = append(paths, "/ui/incidents/"+incident+"/"+action)
	}
	if id, err := d.svc.ListUpstreams(d.asOwner(t.Context())); err == nil {
		for _, u := range id.Upstreams {
			paths = append(paths, newUpstreamPath+"/"+u.ID, newUpstreamPath+"/"+u.ID+"/"+key.ID)
		}
	}
	o := d.operator()
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	changed := d.db.Watch(ctx)
	audited := func() int {
		page, err := d.svc.Audit(d.asOwner(t.Context()), admin.AuditQuery{})
		if err != nil {
			t.Fatal(err)
		}
		return len(page.Entries)
	}
	before := audited()
	for _, path := range paths {
		for _, method := range []string{"GET", "HEAD"} {
			if a := o.do(method, path, url.Values{}); a.status >= 500 {
				t.Errorf("%s %s: %d", method, path, a.status)
			}
			select {
			case <-changed:
				t.Fatalf("%s %s changed something in the store", method, path)
			default:
			}
			if now := audited(); now != before {
				t.Fatalf("%s %s wrote to the audit log (%d entries, then %d)", method, path, before, now)
			}
		}
	}
	// The watch does hear a change, so that its silence means something.
	d.key("control", "openai", safePolicy)
	select {
	case <-changed:
	default:
		t.Error("the store did not tell its watcher of a change")
	}
}
