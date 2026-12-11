package dashboard

// The UX bar of the dashboard: no page shows a blank pane or a raw error. This
// walks every page and, one after the other, makes each read of the admin
// service fail, and holds the page to say that it could not load, and what to
// do next.

import (
	"context"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

const diskIsGone = "the disk is gone"

// unreadable is the admin service with one read that fails, and a record of
// which reads were made.
type unreadable struct {
	dashboardAdmin
	state *unreadableState
}

type unreadableState struct {
	mu     sync.Mutex
	fail   string
	called map[string]bool
}

func (u unreadable) read(name string) error {
	u.state.mu.Lock()
	defer u.state.mu.Unlock()
	u.state.called[name] = true
	if u.state.fail == name {
		return errors.New(diskIsGone)
	}
	return nil
}

func (u unreadable) ListIncidents(ctx context.Context, q admin.IncidentQuery) (admin.IncidentList, error) {
	if err := u.read("ListIncidents"); err != nil {
		return admin.IncidentList{}, err
	}
	return u.dashboardAdmin.ListIncidents(ctx, q)
}
func (u unreadable) ListKeys(ctx context.Context, q admin.KeyQuery) (admin.KeyList, error) {
	if err := u.read("ListKeys"); err != nil {
		return admin.KeyList{}, err
	}
	return u.dashboardAdmin.ListKeys(ctx, q)
}
func (u unreadable) ListCanaries(ctx context.Context) (admin.CanaryList, error) {
	if err := u.read("ListCanaries"); err != nil {
		return admin.CanaryList{}, err
	}
	return u.dashboardAdmin.ListCanaries(ctx)
}
func (u unreadable) ListUpstreams(ctx context.Context) (admin.UpstreamList, error) {
	if err := u.read("ListUpstreams"); err != nil {
		return admin.UpstreamList{}, err
	}
	return u.dashboardAdmin.ListUpstreams(ctx)
}
func (u unreadable) ListChannels(ctx context.Context) (admin.ChannelList, error) {
	if err := u.read("ListChannels"); err != nil {
		return admin.ChannelList{}, err
	}
	return u.dashboardAdmin.ListChannels(ctx)
}
func (u unreadable) Events(ctx context.Context, q admin.EventQuery) (admin.EventPage, error) {
	if err := u.read("Events"); err != nil {
		return admin.EventPage{}, err
	}
	return u.dashboardAdmin.Events(ctx, q)
}
func (u unreadable) GetIncident(ctx context.Context, r admin.IncidentRef) (admin.IncidentDetail, error) {
	if err := u.read("GetIncident"); err != nil {
		return admin.IncidentDetail{}, err
	}
	return u.dashboardAdmin.GetIncident(ctx, r)
}
func (u unreadable) GetKey(ctx context.Context, r admin.KeyRef) (admin.Key, error) {
	if err := u.read("GetKey"); err != nil {
		return admin.Key{}, err
	}
	return u.dashboardAdmin.GetKey(ctx, r)
}
func (u unreadable) GetCanary(ctx context.Context, r admin.CanaryRef) (admin.Canary, error) {
	if err := u.read("GetCanary"); err != nil {
		return admin.Canary{}, err
	}
	return u.dashboardAdmin.GetCanary(ctx, r)
}
func (u unreadable) ListPrices(ctx context.Context, q admin.PriceQuery) (admin.PriceList, error) {
	if err := u.read("ListPrices"); err != nil {
		return admin.PriceList{}, err
	}
	return u.dashboardAdmin.ListPrices(ctx, q)
}
func (u unreadable) PriceDataStatus(ctx context.Context) (admin.PriceDataStatus, error) {
	if err := u.read("PriceDataStatus"); err != nil {
		return admin.PriceDataStatus{}, err
	}
	return u.dashboardAdmin.PriceDataStatus(ctx)
}
func (u unreadable) GetUpstream(ctx context.Context, r admin.UpstreamRef) (admin.Upstream, error) {
	if err := u.read("GetUpstream"); err != nil {
		return admin.Upstream{}, err
	}
	return u.dashboardAdmin.GetUpstream(ctx, r)
}
func (u unreadable) ListPresets(ctx context.Context) (admin.PresetList, error) {
	if err := u.read("ListPresets"); err != nil {
		return admin.PresetList{}, err
	}
	return u.dashboardAdmin.ListPresets(ctx)
}
func (u unreadable) Places(ctx context.Context, q admin.PlaceQuery) (admin.KeyPlaces, error) {
	if err := u.read("Places"); err != nil {
		return admin.KeyPlaces{}, err
	}
	return u.dashboardAdmin.Places(ctx, q)
}
func (u unreadable) KeyCallers(ctx context.Context, r admin.KeyRef) (admin.KeyCallers, error) {
	if err := u.read("KeyCallers"); err != nil {
		return admin.KeyCallers{}, err
	}
	return u.dashboardAdmin.KeyCallers(ctx, r)
}
func (u unreadable) KeyRotations(ctx context.Context, r admin.KeyRef) (admin.KeyRotations, error) {
	if err := u.read("KeyRotations"); err != nil {
		return admin.KeyRotations{}, err
	}
	return u.dashboardAdmin.KeyRotations(ctx, r)
}
func (u unreadable) ListKnownSources(ctx context.Context, q admin.KnownSourceQuery) (admin.KnownSourceList, error) {
	if err := u.read("ListKnownSources"); err != nil {
		return admin.KnownSourceList{}, err
	}
	return u.dashboardAdmin.ListKnownSources(ctx, q)
}
func (u unreadable) Audit(ctx context.Context, q admin.AuditQuery) (admin.AuditPage, error) {
	if err := u.read("Audit"); err != nil {
		return admin.AuditPage{}, err
	}
	return u.dashboardAdmin.Audit(ctx, q)
}
func (u unreadable) AuditNames(ctx context.Context) (admin.AuditNames, error) {
	if err := u.read("AuditNames"); err != nil {
		return admin.AuditNames{}, err
	}
	return u.dashboardAdmin.AuditNames(ctx)
}

// readsOfTheService are the reads above: a new read must be added to both, or
// the test below fails for a page that makes it.
var readsOfTheService = []string{"ListIncidents", "ListKeys", "ListCanaries", "ListUpstreams", "Events", "GetIncident", "GetKey", "GetCanary",
	"ListPrices", "PriceDataStatus", "GetUpstream", "ListPresets", "Places", "KeyCallers", "KeyRotations", "ListKnownSources", "Audit", "AuditNames", "ListChannels"}

// TestNoPageShowsAFailedReadAsBlankOrRaw makes each read of the admin service
// fail in turn, and loads every page, whole and as the fragment htmx asks for.
// A page that makes the read says it could not load and what to do, and never
// says why in the words of the failure.
func TestNoPageShowsAFailedReadAsBlankOrRaw(t *testing.T) {
	state := &unreadableState{called: map[string]bool{}}
	d := serveDashboard(t, func(s *Server) { s.auth = unreadable{s.auth, state} })
	paths := unreadablePages(d)
	o := d.operator()
	for _, path := range paths {
		for _, fragment := range []string{"", paneTarget, workspaceTarget} {
			if a := get(o, path, fragment); a.status != 200 {
				t.Fatalf("%s %s: %d before any failure", path, fragment, a.status)
			}
		}
	}
	made := map[string]bool{} // the reads some page makes
	checks := 0
	for _, name := range readsOfTheService {
		for _, path := range paths {
			for _, fragment := range []string{"", paneTarget, workspaceTarget} {
				state.mu.Lock()
				state.fail, state.called = name, map[string]bool{}
				state.mu.Unlock()
				a := get(o, path, fragment)
				state.mu.Lock()
				called := state.called[name]
				state.mu.Unlock()
				text := readable(a.body)
				where := name + " fails at " + path + " " + fragment
				if strings.Contains(a.body, diskIsGone) {
					t.Errorf("%s: the page shows the failure itself", where)
				}
				if !called {
					continue
				}
				made[name] = true
				checks++
				if !strings.Contains(text, "could not be loaded") && !strings.Contains(text, "could not work out") {
					t.Errorf("%s: the page does not say it could not load (%d):\n%.400s", where, a.status, text)
				}
				if fragment != workspaceTarget && !strings.Contains(text, "What to do") && !strings.Contains(text, "Try again") {
					t.Errorf("%s: the page does not say what to do next (%d):\n%.400s", where, a.status, text)
				}
			}
		}
	}
	t.Logf("%d failed reads checked", checks)
	for _, name := range readsOfTheService {
		if !made[name] {
			t.Errorf("no page makes the read %s", name)
		}
	}
}

func get(o *signedIn, path, fragment string) answer {
	o.d.t.Helper()
	if fragment == "" {
		return o.get(path)
	}
	return o.do("GET", path, nil, "HX-Request", "true", "HX-Target", fragment)
}

// unreadablePages seeds an install and says every page of it.
func unreadablePages(d *live) []string {
	key := aWatchedKey(d)
	canary := d.canary("decoy", "planted-0123456789abcdef")
	d.upstream("anthropic")
	d.record(unpricedRequest(key.Key.ID, "gpt-9-turbo", time.Hour))
	incident := d.fire(key.Key.ID, "new_client", store.SeverityMedium, 0, newCountry("DE"))
	return []string{"/ui/", "/ui/incidents/" + strconv.FormatInt(incident.ID, 10), "/ui/prices",
		"/ui/keys", "/ui/keys/" + key.Key.ID, "/ui/keys/" + key.Key.ID + "/edit", "/ui/keys/" + canary.Canary.ID, "/ui/keys/new",
		canariesPath, newCanaryPath, sourcesPath, newSourcePath,
		"/ui/upstreams", "/ui/upstreams/openai", newUpstreamPath, "/ui/feed", "/ui/audit", alertsPath}
}

// The review of connecting a provider reads the upstreams to see whether the
// name is taken: if it cannot, it says so, and keeps no secret.
func TestConnectingAProviderSaysWhenItCannotCheckTheName(t *testing.T) {
	state := &unreadableState{fail: "ListUpstreams", called: map[string]bool{}}
	d := serveDashboard(t, func(s *Server) { s.auth = unreadable{s.auth, state} })
	o := d.operator()
	a := o.post(newUpstreamPath, url.Values{"step": {"review"}, "preset": {"openai"}, "name": {"gateway"}, "base_url": {""}})
	text := readable(a.body)
	if a.status != 500 || !strings.Contains(text, "could not be loaded") || !strings.Contains(text, "What to do") || strings.Contains(a.body, diskIsGone) {
		t.Errorf("%d: %.400s", a.status, text)
	}
}
