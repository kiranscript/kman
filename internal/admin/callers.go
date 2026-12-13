package admin

import (
	"context"
	"slices"
	"strconv"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// CallersWindow is how far back KeyCallers looks.
const CallersWindow = 7 * 24 * time.Hour

// maxCallers is how many callers KeyCallers lists. The key's total is always
// given, so a longer list is said to be longer.
const maxCallers = 50

// KeyCallers is who called a key in the last 7 days.
type KeyCallers struct {
	KeyID   string      `json:"key_id"`
	Since   time.Time   `json:"since" doc:"The start of the 7 days. Events older than the retention setting are gone, so a shorter retention shows less."`
	Callers []KeyCaller `json:"callers" doc:"The most recently seen first, at most 50. A caller is the events that show the same client, country and AS, and the same client address when expose_client_addresses is on."`
	Total   int         `json:"total" doc:"How many callers there are. More than the length of callers when the list was cut."`
	// AddressesWithheld says why no caller has an address.
	AddressesWithheld bool  `json:"addresses_withheld,omitempty" doc:"Client addresses were left out, and no CIDR known source was matched, because expose_client_addresses is off."`
	GeoIP             GeoIP `json:"geoip" doc:"Which GeoIP databases kman has. A caller has no country or AS when it has none, or when no database holds the address."`
}

// KeyCaller is what one caller did with a key. A field is absent when its
// requests showed none.
type KeyCaller struct {
	Client    string    `json:"client,omitempty" doc:"The User-Agent reduced to a product and major version, or none."`
	Country   string    `json:"country,omitempty"`
	ASN       string    `json:"asn,omitempty" doc:"The autonomous system number."`
	ASOrg     string    `json:"as_org,omitempty" doc:"The autonomous system's organisation."`
	Address   string    `json:"address,omitempty" doc:"The client address, only when expose_client_addresses is on."`
	Requests  int64     `json:"requests" doc:"Requests kman forwarded, and realtime sessions."`
	Refused   int64     `json:"refused" doc:"Requests kman refused."`
	FirstSeen time.Time `json:"first_seen" doc:"The first of these requests in the 7 days."`
	LastSeen  time.Time `json:"last_seen"`
	// Known is empty for a caller no known source names.
	Known []SourceMatch `json:"known,omitempty" doc:"The known sources that apply to the key and name this caller's country, AS, client or address. Each names only that: a known country says nothing of who is calling from it. None applies to a canary."`
}

// KeyCallers says who called a key in the last 7 days, from the events kept. A
// client is not personal data and is always given; an address is, so it is
// given only when the install turned on expose_client_addresses. It reads and
// changes nothing.
func (s *Service) KeyCallers(ctx context.Context, req KeyRef) (KeyCallers, error) {
	out := KeyCallers{KeyID: req.ID, Since: s.now().Add(-CallersWindow), Callers: []KeyCaller{}, GeoIP: s.geoIP()}
	err := s.read(ctx, func(tx *store.Tx) error {
		settings, err := s.loadSettings(tx)
		if err != nil {
			return err
		}
		out.AddressesWithheld = !settings.ExposeClientAddresses
		k, err := tx.Key(req.ID)
		if err != nil {
			return fromStore(err, "key "+req.ID)
		}
		sources, err := sourcesOf(tx, k)
		if err != nil {
			return err
		}
		orgs, err := tx.Places(k.ID, store.PlaceASN)
		if err != nil {
			return err
		}
		org := map[string]string{}
		for _, p := range orgs {
			org[p.Value] = p.Label
		}
		rows, total, err := tx.KeyCallers(k.ID, out.Since, settings.ExposeClientAddresses, maxCallers)
		if err != nil {
			return err
		}
		out.Total = total
		for _, r := range rows {
			c := KeyCaller{Client: r.Client, Country: r.Country, Address: r.IP, Requests: r.Requests, Refused: r.Blocked,
				FirstSeen: r.FirstSeen, LastSeen: r.LastSeen}
			if r.ASN != 0 {
				c.ASN = strconv.FormatInt(r.ASN, 10)
				c.ASOrg = org[c.ASN]
			}
			c.Known = slices.Concat(naming(sources, store.PlaceCountry, c.Country), naming(sources, store.PlaceASN, c.ASN),
				naming(sources, store.PlaceNetwork, c.Address), naming(sources, store.PlaceClient, c.Client))
			out.Callers = append(out.Callers, c)
		}
		return nil
	})
	return out, err
}
