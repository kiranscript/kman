package dashboard

import "github.com/kiranscript/kman/internal/admin"

// geoipGap says what kman cannot tell of where a request came from, for want of a
// GeoIP database. Empty when it has both: a request it has no country for then is
// one the databases do not hold, which is not for the page to explain.
func geoipGap(g admin.GeoIP) string {
	switch {
	case !g.Country && !g.ASN:
		return "kman has no GeoIP database, so it cannot say which country or network a request came from."
	case !g.Country:
		return "kman has no GeoIP country database, so it cannot say which country a request came from."
	case !g.ASN:
		return "kman has no GeoIP ASN database, so it cannot say which network a request came from."
	}
	return ""
}
