package admin

import (
	"context"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// PlaceQuery names a key, and optionally the kind of place to list.
type PlaceQuery struct {
	ID   string `json:"-" path:"id" doc:"The key id."`
	Kind string `json:"-" query:"kind" doc:"Only places of this kind: country, asn, network or client."`
}

// KeyPlaces is every place a key has been used from, and every client that used
// it.
type KeyPlaces struct {
	KeyID  string  `json:"key_id"`
	Places []Place `json:"places" doc:"Most recently seen first."`
	// NetworksWithheld says network places were left out: a network is a
	// client's /24 or /64, which identifies a person or an office, so the admin
	// API gives them out only with expose_client_addresses on.
	NetworksWithheld bool  `json:"networks_withheld,omitempty" doc:"Network places were left out because expose_client_addresses is off."`
	GeoIP            GeoIP `json:"geoip" doc:"Which GeoIP databases kman has. Without one, a key has no country or AS places."`
}

// Place is one place a key has been used from: a country, an autonomous system,
// or a network; or, alongside them, one client that used it. It counts requests
// kman forwarded and requests it refused, so a key that is disabled, or locked
// to other addresses, still shows where it turned up. A client is not personal
// data, so unlike a network it is always given out (ADR 0012).
type Place struct {
	Kind      string    `json:"kind" doc:"country, asn, network or client."`
	Value     string    `json:"value" doc:"An ISO 3166-1 alpha-2 country code, an AS number, an IPv4 /24 or IPv6 /64 network, or a client: the User-Agent reduced to a product and major version, such as openai-python/3, or none. Empty for the other row."`
	Other     bool      `json:"other,omitempty" doc:"This row counts every place of its kind past the first 1,000 the key was seen from."`
	Label     string    `json:"label,omitempty" doc:"A name for the value, when kman has one: an AS's organisation, from the ASN database."`
	FirstSeen time.Time `json:"first_seen"`
	LastSeen  time.Time `json:"last_seen"`
	Requests  int64     `json:"requests" doc:"Requests kman forwarded from here, and realtime sessions."`
	Refused   int64     `json:"refused" doc:"Requests kman refused from here."`
	// WithoutSecret is part of Refused.
	WithoutSecret int64 `json:"without_secret,omitempty" doc:"How many of the refused requests named the key without a working secret. Anyone who knows the key id can send those, so they show nothing about where the key is used from."`
	// Known is empty for most places.
	Known []SourceMatch `json:"known,omitempty" doc:"The known sources that apply to the key and name this place: a country, ASN or client source of this value, or a CIDR source that holds all of this network. None applies to a canary."`
}

// Places returns where a key has been used from, most recently seen first. It
// reads places, which outlive the events: a place's first sight stays true
// after its events are pruned.
func (s *Service) Places(ctx context.Context, req PlaceQuery) (KeyPlaces, error) {
	switch req.Kind {
	case "", store.PlaceCountry, store.PlaceASN, store.PlaceNetwork, store.PlaceClient:
	default:
		return KeyPlaces{}, errorf(CodeInvalid, "kind %q is not one of country, asn, network or client", req.Kind)
	}
	out := KeyPlaces{KeyID: req.ID, Places: []Place{}, GeoIP: s.geoIP()}
	err := s.read(ctx, func(tx *store.Tx) error {
		settings, err := s.loadSettings(tx)
		if err != nil {
			return err
		}
		if req.Kind == store.PlaceNetwork && !settings.ExposeClientAddresses {
			return errorf(CodeConflict, "the admin API does not give out networks until you turn client addresses on: turn on expose_client_addresses in Dashboard Settings or PATCH /admin/v1/settings")
		}
		k, err := tx.Key(req.ID)
		if err != nil {
			return fromStore(err, "key "+req.ID)
		}
		sources, err := sourcesOf(tx, k)
		if err != nil {
			return err
		}
		rows, err := tx.Places(req.ID, req.Kind)
		if err != nil {
			return err
		}
		for _, p := range rows {
			if p.Kind == store.PlaceNetwork && !settings.ExposeClientAddresses {
				out.NetworksWithheld = true
				continue
			}
			out.Places = append(out.Places, Place{
				Kind: p.Kind, Value: p.Value, Other: p.Value == store.PlaceOther, Label: p.Label,
				FirstSeen: p.FirstSeen, LastSeen: p.LastSeen, Requests: p.Count, Refused: p.Blocked, WithoutSecret: p.Unproven,
				Known: naming(sources, p.Kind, p.Value),
			})
		}
		return nil
	})
	return out, err
}
