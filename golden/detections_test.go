package golden

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/detect"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/store"
)

// scenario is a scripted run of internal/detect/testdata/replay, which its own
// test replays too. The fields are described there.
type scenario struct {
	Start time.Time `json:"start"`
	Keys  []struct {
		Name   string `json:"name"`
		Canary bool   `json:"canary"`
		Policy string `json:"policy"`
	} `json:"keys"`
	LearningPeriod string `json:"learning_period"`
	KnownSources   []struct {
		Key   string `json:"key"`
		Kind  string `json:"kind"`
		Value string `json:"value"`
		Label string `json:"label"`
	} `json:"known_sources"`
	Steps       []step `json:"steps"`
	Description string `json:"description"`
}

type step struct {
	Batch   []step `json:"batch"`
	At      string `json:"at"`
	Key     string `json:"key"`
	Kind    string `json:"kind"`
	IP      string `json:"ip"`
	Country string `json:"country"`
	ASN     int64  `json:"asn"`
	ASOrg   string `json:"as_org"`
	Client  string `json:"client"`
	Code    string `json:"code"`
	Repeat  int    `json:"repeat"`
}

type detectionOut struct {
	ID       int64  `json:"id"`
	Incident int64  `json:"incident"`
	Key      string `json:"key"`
	At       string `json:"at"`
	Rule     string `json:"rule"`
	Severity string `json:"severity"`
	Evidence string `json:"evidence_json"`
}

type alertOut struct {
	Change string `json:"change"`
	// Incident is the incident as it was when the alert was queued.
	Incident incidentOut `json:"incident"`
	About    int64       `json:"about_detection"`
}

type incidentOut struct {
	ID         int64    `json:"id"`
	Key        string   `json:"key"`
	State      string   `json:"state"`
	Severity   string   `json:"severity"`
	Rules      []string `json:"rules"`
	Detections int64    `json:"detections"`
	Opened     string   `json:"opened_at"`
	LastFired  string   `json:"last_fired_at"`
}

type stepOut struct {
	Detections []detectionOut `json:"detections"`
	Alerts     []alertOut     `json:"alerts"`
}

func stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func incidentOf(i store.Incident) incidentOut {
	return incidentOut{i.ID, i.KeyID, i.State, string(i.Severity), i.Rules(), i.Detections, stamp(i.OpenedAt), stamp(i.LastFiredAt)}
}

// alertLog keeps the incident alerts the engine queues.
type alertLog struct{ queued []alertOut }

func (a *alertLog) AlertIncident(_ *store.Tx, change string, inc store.Incident, det store.Detection) error {
	a.queued = append(a.queued, alertOut{change, incidentOf(inc), det.ID})
	return nil
}

func (a *alertLog) Wake() {}

func detections(t *testing.T) []section {
	type replayCase struct {
		Name     string          `json:"name"`
		Scenario json.RawMessage `json:"scenario"`
		KeyIDs   []string        `json:"key_ids"` // of scenario.keys, in order
		Steps    []stepOut       `json:"steps"`
		// Incidents are those there are at the end, the first opened first.
		Incidents []incidentOut `json:"incidents"`
	}
	files, err := filepath.Glob("../internal/detect/testdata/replay/*.json")
	if err != nil || len(files) == 0 {
		t.Fatalf("no replay scenarios: %v", err)
	}
	var replays []any
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var sc scenario
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields() // a field this replay doesn't know would be recorded as if it did nothing
		if err := dec.Decode(&sc); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		c := replayCase{Name: strings.TrimSuffix(filepath.Base(file), ".json"), Scenario: raw}
		c.KeyIDs, c.Steps, c.Incidents = replay(t, sc)
		replays = append(replays, c)
	}
	return []section{{"replays", replays}, {"known_sources", knownSources(t)}, {"networks", networks()}}
}

// replay writes the events of a scenario to a store, one batch at a time, as the
// event writer does, and returns what the engine made of each step.
func replay(t *testing.T, sc scenario) (ids []string, steps []stepOut, incidents []incidentOut) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, store.Options{Dir: t.TempDir(), Now: sc.Start})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	do := func(f func(*store.Tx) error) {
		t.Helper()
		if err := st.Do(ctx, f); err != nil {
			t.Fatal(err)
		}
	}
	idOf := map[string]string{"": ""} // a known source with no key is the install's
	do(func(tx *store.Tx) error { return seed(tx, sc, idOf, &ids) })

	var now time.Time
	alerts := &alertLog{}
	engine := detect.New(detect.Options{Store: st, Now: func() time.Time { return now }, Alerts: alerts})
	sink := events.SQLite(st, engine)
	write := func(evs []events.Event) {
		t.Helper()
		for _, e := range evs {
			if e.Time.After(now) {
				now = e.Time
			}
		}
		if err := sink.AddEvents(ctx, evs); err != nil {
			t.Fatal(err)
		}
	}
	at := func(s string) time.Duration {
		t.Helper()
		d, err := offset(s)
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	event := func(s step, at time.Duration) events.Event {
		id, ok := idOf[s.Key]
		if !ok || id == "" {
			t.Fatalf("no key %q", s.Key)
		}
		e := events.Event{Time: sc.Start.Add(at), Kind: events.Kind(s.Kind), KeyID: id, Country: s.Country, ASN: s.ASN, ASOrg: s.ASOrg, Client: s.Client, BlockedCode: s.Code, Status: 200}
		switch e.Kind {
		case "":
			e.Kind = events.KindRequest
		case events.KindBlocked:
			e.Status = 403
		}
		if s.IP != "" {
			e.ClientIP = netip.MustParseAddr(s.IP)
		}
		return e
	}

	var lastDetection int64
	for _, s := range sc.Steps {
		base := at(s.At)
		if len(s.Batch) > 0 {
			var batch []events.Event
			for _, b := range s.Batch {
				when := base
				if b.At != "" {
					when = at(b.At)
				}
				batch = append(batch, event(b, when))
			}
			write(batch)
		} else {
			for i := range max(s.Repeat, 1) {
				one := s
				one.Client = strings.ReplaceAll(s.Client, "{i}", strconv.Itoa(i))
				write([]events.Event{event(one, base.Truncate(time.Second)+time.Duration(i)*time.Second)})
			}
		}
		out := stepOut{Detections: []detectionOut{}, Alerts: []alertOut{}}
		do(func(tx *store.Tx) error {
			incs, err := tx.Incidents(store.IncidentFilter{})
			if err != nil {
				return err
			}
			for _, inc := range incs {
				all, err := tx.Detections(inc.ID, 1000)
				if err != nil {
					return err
				}
				for _, d := range all {
					if d.ID > lastDetection {
						out.Detections = append(out.Detections, detectionOut{d.ID, d.IncidentID, d.KeyID, stamp(d.At), d.Rule, string(d.Severity), d.EvidenceJSON})
					}
				}
			}
			return nil
		})
		slices.SortFunc(out.Detections, func(a, b detectionOut) int { return int(a.ID - b.ID) })
		for _, d := range out.Detections {
			lastDetection = max(lastDetection, d.ID)
		}
		out.Alerts = append(out.Alerts, alerts.queued...)
		alerts.queued = nil
		steps = append(steps, out)
	}

	incidents = []incidentOut{}
	do(func(tx *store.Tx) error {
		incs, err := tx.Incidents(store.IncidentFilter{})
		for _, inc := range incs {
			incidents = append(incidents, incidentOf(inc))
		}
		return err
	})
	slices.SortFunc(incidents, func(a, b incidentOut) int { return int(a.ID - b.ID) })
	return ids, steps, incidents
}

// seed makes the keys, the setting and the known sources a scenario starts with.
func seed(tx *store.Tx, sc scenario, idOf map[string]string, ids *[]string) error {
	if err := tx.CreateDataKey(store.DataKey{ID: "dek_1", Wrapped: []byte("w"), Nonce: []byte("n"), KEKFingerprint: "mkf_1", CreatedAt: sc.Start}); err != nil {
		return err
	}
	u, err := tx.CreateUpstream(store.Upstream{Name: "openai", Preset: "openai", PresetVersion: 1, Profile: "openai", Host: "api.openai.com", Port: 443, TLS: true,
		PathAllowlistJSON: `["/v1/"]`, PriceMultiplierPPM: 1_000_000, CreatedAt: sc.Start, UpdatedAt: sc.Start})
	if err != nil {
		return err
	}
	if _, err := tx.CreateCredential(store.Credential{ID: "cr_1", UpstreamID: u.ID, Name: "main", Ciphertext: []byte("c"), Nonce: []byte("n"), DataKeyID: "dek_1", Last4: "abcd", CreatedAt: sc.Start}); err != nil {
		return err
	}
	for i, k := range sc.Keys {
		vk := store.VirtualKey{ID: fmt.Sprintf("%08x", 0xa0000001+i), Name: k.Name, CredentialID: "cr_1", PolicyJSON: k.Policy, PolicyVersion: 1, TagsJSON: `[]`, CreatedAt: sc.Start}
		if k.Canary {
			vk.Kind, vk.CredentialID = store.KeyCanary, ""
		}
		if vk.PolicyJSON == "" {
			vk.PolicyJSON = `{}`
		}
		if _, err := tx.CreateKey(vk, bytes.Repeat([]byte{byte(i)}, 32)); err != nil {
			return err
		}
		idOf[k.Name] = vk.ID
		*ids = append(*ids, vk.ID)
	}
	if sc.LearningPeriod != "" {
		d, err := policy.ParsePeriod(sc.LearningPeriod)
		if err != nil {
			return err
		}
		if _, err := tx.PutSetting(store.Setting{Key: store.SettingLearningPeriod, ValueJSON: strconv.FormatInt(int64(d/time.Second), 10), UpdatedAt: sc.Start}); err != nil {
			return err
		}
	}
	for _, ks := range sc.KnownSources {
		if _, err := tx.CreateKnownSource(store.KnownSource{Scope: idOf[ks.Key], Kind: ks.Kind, Value: ks.Value, Label: ks.Label, CreatedBy: "owner", CreatedAt: sc.Start}); err != nil {
			return err
		}
	}
	return nil
}

// offset reads a scenario's offset from its start: days, then a Go duration,
// either of them optional, such as 8d, 8d1m or 191h59m.
func offset(s string) (time.Duration, error) {
	var d time.Duration
	if days, rest, ok := strings.Cut(s, "d"); ok {
		n, err := strconv.Atoi(days)
		if err != nil {
			return 0, err
		}
		d, s = time.Duration(n)*24*time.Hour, rest
	}
	if s == "" {
		return d, nil
	}
	rest, err := time.ParseDuration(s)
	return d + rest, err
}

func knownSources(t *testing.T) []any {
	type source struct {
		ID    int64  `json:"id"`
		Key   string `json:"key"` // empty for the install's
		Kind  string `json:"kind"`
		Value string `json:"value"`
	}
	type sourceCase struct {
		Name    string   `json:"name"`
		Sources []source `json:"sources"`
		Key     string   `json:"key"`
		Canary  bool     `json:"canary"`
		Kind    string   `json:"kind"`
		Address string   `json:"address"`
		Country string   `json:"country"`
		ASN     int64    `json:"asn"`
		Client  string   `json:"client"`
		Want    *int64   `json:"want"` // the id of the source that covers it
	}
	var out []any
	add := func(c sourceCase) {
		var sources []store.KnownSource
		for _, s := range c.Sources {
			sources = append(sources, store.KnownSource{ID: s.ID, Scope: s.Key, Kind: s.Kind, Value: s.Value})
		}
		o := detect.Origin{Country: c.Country, ASN: c.ASN, Client: c.Client}
		if c.Address != "" {
			var err error
			if o.Addr, err = netip.ParseAddr(c.Address); err != nil {
				t.Fatal(err)
			}
		}
		if got, ok := detect.MatchKnownPlace(sources, c.Key, c.Canary, c.Kind, o); ok {
			c.Want = &got.ID
		}
		out = append(out, c)
	}
	const app, other = "abcd1234", "beef5678"
	by := []source{{1, "", store.SourceCIDR, "203.0.113.0/24"}, {2, "", store.SourceCountry, "DE"}, {3, "", store.SourceASN, "3320"}, {4, "", store.SourceClient, "curl/8"},
		{5, other, store.SourceCountry, "FR"}, {6, "", store.SourceCIDR, "2001:db8::/32"}}
	const country, asn, network, client = store.PlaceCountry, store.PlaceASN, store.PlaceNetwork, store.PlaceClient
	for _, c := range []sourceCase{
		{Name: "an address in a CIDR", Kind: network, Address: "203.0.113.77"},
		{Name: "the same address mapped into IPv6", Kind: network, Address: "::ffff:203.0.113.77"},
		{Name: "an address outside", Kind: network, Address: "203.0.114.1"},
		{Name: "an IPv6 address in a v6 CIDR", Kind: network, Address: "2001:db8:1::1"},
		{Name: "a country", Kind: country, Country: "DE"}, {Name: "another country", Kind: country, Country: "US"},
		{Name: "an ASN", Kind: asn, ASN: 3320}, {Name: "another ASN", Kind: asn, ASN: 1},
		{Name: "a client", Kind: client, Client: "curl/8"}, {Name: "another client version", Kind: client, Client: "curl/7"},
		{Name: "a source for another key", Kind: country, Country: "FR"}, {Name: "a key's own source", Key: other, Kind: country, Country: "FR"},
		{Name: "nothing is known", Kind: country},
	} {
		c.Sources = by
		if c.Key == "" {
			c.Key = app
		}
		add(c)
	}
	for i, s := range by[:4] {
		for _, kind := range []string{country, asn, network, client} {
			for _, address := range []string{"203.0.113.77", "198.51.100.1"} {
				add(sourceCase{Name: "a " + s.Kind + " source and a new " + kind, Sources: by[i : i+1], Key: app, Kind: kind, Address: address, Country: "DE", ASN: 3320, Client: "curl/8"})
			}
		}
	}
	for _, kind := range []string{country, asn, network, client} {
		add(sourceCase{Name: "a canary is never silenced", Sources: by, Key: app, Canary: true, Kind: kind, Address: "203.0.113.77", Country: "DE", ASN: 3320, Client: "curl/8"})
	}
	return out
}

func networks() []any {
	type networkCase struct {
		Address string `json:"address"`
		Want    string `json:"want"`
	}
	var out []any
	for _, s := range []string{"198.51.100.7", "0.0.0.0", "255.255.255.255", "::ffff:198.51.100.7", "2001:db8:1:2:3:4:5:6", "2001:DB8::1", "::1", "::", "fe80::1%eth0", "", "nope", "198.51.100.7:80", "198.51.100.07"} {
		out = append(out, networkCase{s, store.NetworkOf(s)})
	}
	return out
}
