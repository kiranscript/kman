package admin

// GeoIP says which GeoIP databases kman has loaded (kman.yaml, geoip). Without
// one, a request's country or network operator is unknown, which tables of where
// requests came from say instead of leaving a blank unexplained.
type GeoIP struct {
	Country bool `json:"country" doc:"A country database is loaded: requests are given a country."`
	ASN     bool `json:"asn" doc:"An ASN database is loaded: requests are given an autonomous system number and its organisation."`
}

// geoIP is which databases kman has, as serve says.
func (s *Service) geoIP() GeoIP {
	if s.geoip == nil {
		return GeoIP{}
	}
	return s.geoip()
}
