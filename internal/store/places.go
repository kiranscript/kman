package store

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

// The kinds of place a key is used from (#84).
const (
	PlaceCountry = "country" // an ISO 3166-1 alpha-2 code
	PlaceASN     = "asn"     // an autonomous system number, in decimal
	PlaceNetwork = "network" // an IPv4 /24 or an IPv6 /64
	PlaceClient  = "client"  // a User-Agent reduced to a product and major version, or none (#86)
)

// MaxPlacesPerKind is how many places of one kind a key keeps. A key seen from
// more, as a leaked key used from everywhere would be, counts the rest in one
// row of value PlaceOther, so the table stays bounded however it is used.
const MaxPlacesPerKind = 1000

// PlaceOther is the value of the row that counts a key's places of one kind
// past MaxPlacesPerKind.
const PlaceOther = ""

// unprovenPlace begins the stored value of a place seen only in requests that
// named the key without a working secret. They are rows of their own, so that
// such a request never makes a place one the key has been used from: the
// location rules still find it new, it is not usual, and it does not fill the
// places a key keeps. No country, ASN, network or client holds the byte. Places
// puts the two together; every other reader leaves these out.
const unprovenPlace = "\x01"

// PlaceRow is one place one key has been used from, from the baseline_places
// table. Places are kept forever, so FirstSeen stays true after the events that
// showed it are pruned.
type PlaceRow struct {
	KeyID, Kind, Value string
	// Label names the value, when kman knows a name: an ASN's organisation.
	Label               string
	FirstSeen, LastSeen time.Time
	Count               int64 // requests kman forwarded, and realtime sessions
	Blocked             int64 // requests kman refused
	// Unproven is how many of Blocked named the key without a working secret.
	// Anyone who knows the key's id can send those.
	Unproven int64
}

// NewPlace is a place that a batch of events gave a key for the first time (a
// row added to baseline_places, not one only updated), found by AddEventsFresh
// in the transaction that stored the batch. The location rules read these
// (#89): a place is new exactly once, and the transaction that recorded it can
// raise what it means.
type NewPlace struct {
	KeyID, Kind, Value string
	// Label names the value, when the event had a name for it: an ASN's
	// organisation.
	Label string
	// At is when the earliest event of the batch that showed the place happened,
	// and Event its index in the rows given to AddEventsFresh (events are not
	// listed in time order).
	At    time.Time
	Event int
}

// placeKey is one key's place.
type placeKey struct{ key, kind, value string }

// placeTally adds up places over a run of events, in the order each was first
// seen, so that past the limit the places kept are the earliest.
type placeTally struct {
	order []placeKey
	m     map[placeKey]*PlaceRow
	first map[placeKey]int // the index of the event that first showed a place
}

func newPlaceTally() *placeTally {
	return &placeTally{m: map[placeKey]*PlaceRow{}, first: map[placeKey]int{}}
}

// add counts the places of one event. An event with no key belongs to no key,
// an event with no address (a Unix socket) has no network, and an event with no
// client (stored before clients were recorded) has none.
func (t *placeTally) add(i int, r EventRow) {
	if r.KeyID == "" {
		return
	}
	if r.Country != "" {
		t.count(i, r, PlaceCountry, r.Country, "")
	}
	if r.ASN != 0 {
		t.count(i, r, PlaceASN, strconv.FormatInt(r.ASN, 10), r.ASOrg)
	}
	if n := networkOf(r.ClientIP); n != "" {
		t.count(i, r, PlaceNetwork, n, "")
	}
	if r.Client != "" {
		t.count(i, r, PlaceClient, r.Client, "")
	}
}

func (t *placeTally) count(i int, r EventRow, kind, value, label string) {
	if r.Unproven {
		value = unprovenPlace + value
	}
	k := placeKey{r.KeyID, kind, value}
	p := t.m[k]
	if p == nil {
		p = &PlaceRow{KeyID: r.KeyID, Kind: kind, Value: value, FirstSeen: r.Time, LastSeen: r.Time}
		t.m[k] = p
		t.order = append(t.order, k)
		t.first[k] = i
	}
	if label != "" {
		p.Label = label
	}
	if r.Time.Before(p.FirstSeen) {
		t.first[k] = i // events are not in time order: the earliest one is the place's first
	}
	p.FirstSeen, p.LastSeen = minTime(p.FirstSeen, r.Time), maxTime(p.LastSeen, r.Time)
	if r.Kind == "blocked" {
		p.Blocked++
	} else {
		p.Count++
	}
}

// write adds the tally to baseline_places. A place the key already has is
// updated; a new one is added while the key has fewer than MaxPlacesPerKind of
// its kind, and is counted as PlaceOther after that. It returns the places it
// added, in the order they were first seen: not the overflow row, which is not
// a place.
func (t *placeTally) write(ctx context.Context, tx *sql.Tx) ([]NewPlace, error) {
	if len(t.order) == 0 {
		return nil, nil
	}
	update, err := tx.PrepareContext(ctx, `UPDATE baseline_places SET
			label = COALESCE(NULLIF(?4, ''), label),
			first_seen = MIN(first_seen, ?5), last_seen = MAX(last_seen, ?6),
			count = count + ?7, blocked = blocked + ?8
		WHERE key_id = ?1 AND kind = ?2 AND value = ?3`)
	if err != nil {
		return nil, typed(err, "add places")
	}
	defer update.Close()
	insert, err := tx.PrepareContext(ctx, `INSERT INTO baseline_places (key_id, kind, value, label, first_seen, last_seen, count, blocked)
		VALUES (?1, ?2, ?3, NULLIF(?4, ''), ?5, ?6, ?7, ?8)
		ON CONFLICT (key_id, kind, value) DO UPDATE SET
			first_seen = MIN(first_seen, excluded.first_seen), last_seen = MAX(last_seen, excluded.last_seen),
			count = count + excluded.count, blocked = blocked + excluded.blocked`)
	if err != nil {
		return nil, typed(err, "add places")
	}
	defer insert.Close()
	type keyKind struct {
		key, kind string
		unproven  bool
	}
	kept := map[keyKind]int{} // how many places of a kind a key has, once looked up
	var fresh []NewPlace
	for _, k := range t.order {
		p := t.m[k]
		res, err := update.ExecContext(ctx, p.KeyID, p.Kind, p.Value, p.Label, toMilli(p.FirstSeen), toMilli(p.LastSeen), p.Count, p.Blocked)
		if err != nil {
			return nil, typed(err, "add places of key "+p.KeyID)
		}
		if n, err := res.RowsAffected(); err != nil {
			return nil, typed(err, "add places of key "+p.KeyID)
		} else if n > 0 {
			continue
		}
		unproven := strings.HasPrefix(p.Value, unprovenPlace)
		other := PlaceOther
		if unproven {
			other = unprovenPlace
		}
		kk := keyKind{p.KeyID, p.Kind, unproven}
		n, ok := kept[kk]
		if !ok {
			if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM baseline_places
				WHERE key_id = ?1 AND kind = ?2 AND value <> ?3 AND (substr(value, 1, 1) = char(1)) = ?4`,
				p.KeyID, p.Kind, other, boolInt(unproven)).Scan(&n); err != nil {
				return nil, typed(err, "add places of key "+p.KeyID)
			}
		}
		value, label := p.Value, p.Label
		if n >= MaxPlacesPerKind {
			value, label = other, ""
		} else {
			n++
			if !unproven {
				fresh = append(fresh, NewPlace{KeyID: p.KeyID, Kind: p.Kind, Value: p.Value, Label: p.Label, At: p.FirstSeen, Event: t.first[k]})
			}
		}
		kept[kk] = n
		if _, err := insert.ExecContext(ctx, p.KeyID, p.Kind, value, label, toMilli(p.FirstSeen), toMilli(p.LastSeen), p.Count, p.Blocked); err != nil {
			return nil, typed(err, "add places of key "+p.KeyID)
		}
	}
	return fresh, nil
}

// networkOf is the network an address is counted in: its /24 for IPv4, its /64
// for IPv6 (the same /64 the limiter counts as one address), and nothing for
// no address or one that does not parse.
func networkOf(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return ""
	}
	a = a.Unmap()
	bits := 64
	if a.Is4() {
		bits = 24
	}
	p, err := a.WithZone("").Prefix(bits)
	if err != nil {
		return ""
	}
	return p.String()
}

// NetworkOf is the network an address is counted in: its /24 for IPv4, its /64
// for IPv6, and "" for no address or one that does not parse.
func NetworkOf(ip string) string { return networkOf(ip) }

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

// Places returns the places a key has been used from, most recently seen
// first, then by kind and value. Places seen only without a working secret come
// after the others, however recent, so that one id sent from many programs
// cannot push the key's own places out of a list cut short. An empty kind is every kind. A place seen both
// with and without a working secret is one row.
func (tx *Tx) Places(keyID, kind string) ([]PlaceRow, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT key_id, kind,
			CASE WHEN substr(value, 1, 1) = char(1) THEN substr(value, 2) ELSE value END AS place,
			COALESCE(MAX(label), ''), MIN(first_seen), MAX(last_seen), SUM(count), SUM(blocked),
			SUM(CASE WHEN substr(value, 1, 1) = char(1) THEN blocked ELSE 0 END)
		FROM baseline_places WHERE key_id = ?1 AND (?2 = '' OR kind = ?2)
		GROUP BY key_id, kind, place
		ORDER BY SUM(blocked) = SUM(CASE WHEN substr(value, 1, 1) = char(1) THEN blocked ELSE 0 END) AND SUM(count) = 0, MAX(last_seen) DESC, kind, place`, keyID, kind)
	if err != nil {
		return nil, typed(err, "read places")
	}
	defer rows.Close()
	out := []PlaceRow{}
	for rows.Next() {
		var p PlaceRow
		var first, last int64
		if err := rows.Scan(&p.KeyID, &p.Kind, &p.Value, &p.Label, &first, &last, &p.Count, &p.Blocked, &p.Unproven); err != nil {
			return nil, typed(err, "read places")
		}
		p.FirstSeen, p.LastSeen = fromMilli(first), fromMilli(last)
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read places")
	}
	return out, nil
}

// UsualPlaces returns the places of one kind that a key is used from most: the
// ones it has had forwarded requests from, busiest first, then most recently
// seen, without the overflow row and without the values in except (the places a
// batch has just added, which are what is being compared). When by is not zero,
// only places first seen at or before it count: those the key had when it
// finished learning, and not those a detection since has added. It returns at
// most limit, and how many there are in all.
func (tx *Tx) UsualPlaces(keyID, kind string, except []string, by time.Time, limit int) ([]PlaceRow, int, error) {
	seenBy := int64(math.MaxInt64)
	if !by.IsZero() {
		seenBy = toMilli(by)
	}
	// A key keeps at most MaxPlacesPerKind places of a kind, so reading them all
	// is bounded, and it is one query however many places the caller excludes.
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT key_id, kind, value, COALESCE(label, ''), first_seen, last_seen, count, blocked
		FROM baseline_places WHERE key_id = ?1 AND kind = ?2 AND value <> '' AND count > 0 AND first_seen <= ?3
		ORDER BY count DESC, last_seen DESC, value`, keyID, kind, seenBy)
	if err != nil {
		return nil, 0, typed(err, "read places")
	}
	defer rows.Close()
	skip := make(map[string]bool, len(except))
	for _, v := range except {
		skip[v] = true
	}
	out := []PlaceRow{}
	total := 0
	for rows.Next() {
		var p PlaceRow
		var first, last int64
		if err := rows.Scan(&p.KeyID, &p.Kind, &p.Value, &p.Label, &first, &last, &p.Count, &p.Blocked); err != nil {
			return nil, 0, typed(err, "read places")
		}
		if skip[p.Value] {
			continue
		}
		total++
		if len(out) < limit {
			p.FirstSeen, p.LastSeen = fromMilli(first), fromMilli(last)
			out = append(out, p)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, 0, typed(err, "read places")
	}
	return out, total, nil
}

// A Sighting is when a key was last used, forwarded or refused, and from where:
// what its places say of its latest request. A field is empty when that request
// showed none.
type Sighting struct {
	At                          time.Time
	Country, ASN, ASOrg, Client string
}

// LastSightings returns each key's latest sighting, by key id, or only the key's
// when keyID is not empty. A key never used has none. It reads places, which
// outlive the events, and leaves out requests without a working secret: they say
// nothing about who uses the key.
func (tx *Tx) LastSightings(keyID string) (map[string]Sighting, error) {
	// SQLite takes value and label from the row that holds the MAX.
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT key_id, kind, value, COALESCE(label, ''), MAX(last_seen)
		FROM baseline_places WHERE (?1 = '' OR key_id = ?1) AND substr(value, 1, 1) <> char(1) GROUP BY key_id, kind`, keyID)
	if err != nil {
		return nil, typed(err, "read places")
	}
	defer rows.Close()
	latest := map[string][]PlaceRow{}
	for rows.Next() {
		var p PlaceRow
		var last int64
		if err := rows.Scan(&p.KeyID, &p.Kind, &p.Value, &p.Label, &last); err != nil {
			return nil, typed(err, "read places")
		}
		p.LastSeen = fromMilli(last)
		latest[p.KeyID] = append(latest[p.KeyID], p)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "read places")
	}
	out := make(map[string]Sighting, len(latest))
	for id, places := range latest {
		var s Sighting
		for _, p := range places {
			s.At = maxTime(s.At, p.LastSeen)
		}
		for _, p := range places {
			if !p.LastSeen.Equal(s.At) {
				continue // an earlier request showed this
			}
			switch p.Kind {
			case PlaceCountry:
				s.Country = p.Value
			case PlaceASN:
				s.ASN, s.ASOrg = p.Value, p.Label
			case PlaceClient:
				s.Client = p.Value
			}
		}
		out[id] = s
	}
	return out, nil
}

// LearningStart returns when the key's learning period began, which is its first
// forwarded request or realtime session, and false for a key that has had none
// (one that was only refused has not started to be learned).
func (tx *Tx) LearningStart(keyID string) (time.Time, bool, error) {
	var ms int64
	err := tx.tx.QueryRowContext(tx.ctx, `SELECT started_at FROM key_learning WHERE key_id = ?`, keyID).Scan(&ms)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return time.Time{}, false, nil
	case err != nil:
		return time.Time{}, false, typed(err, "read the learning period of key "+keyID)
	}
	return fromMilli(ms), true, nil
}
