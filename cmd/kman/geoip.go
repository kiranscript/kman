package main

import (
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/policy/geoip"
	"github.com/kiranscript/kman/internal/registry"
)

// GeoIPConfig is the geoip section of kman.yaml: where the GeoIP databases are,
// as absolute paths to MaxMind DB (.mmdb) files. DB-IP Lite publishes country
// and ASN as two files, which Settings -> GeoIP (/ui/settings/geoip) downloads; a database an
// operator supplies may hold both, and may be named for both. With neither set
// kman has no GeoIP: a key can't be locked to countries, and events carry no
// country or ASN.
type GeoIPConfig struct {
	// CountryDB is the database of countries, which country locks need.
	CountryDB string `yaml:"country_db,omitempty"`
	// ASNDB is the database of autonomous system numbers.
	ASNDB string `yaml:"asn_db,omitempty"`
	// Source optionally overrides the DB-IP Lite mirror URL.
	Source string `yaml:"source,omitempty"`
}

func (g GeoIPConfig) enabled() bool { return g.CountryDB != "" || g.ASNDB != "" }

func (g GeoIPConfig) check() error {
	for _, p := range []struct{ key, path string }{{"geoip.country_db", g.CountryDB}, {"geoip.asn_db", g.ASNDB}} {
		if p.path != "" && !filepath.IsAbs(p.path) {
			return fmt.Errorf("%s %q is not an absolute path", p.key, p.path)
		}
	}
	if g.Source != "" {
		u, err := url.Parse(g.Source)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
			return fmt.Errorf("geoip.source %q must be an http or https URL without credentials", g.Source)
		}
	}
	return nil
}

// openGeoIP opens the databases of kman.yaml, and returns nil when it names
// none. A named database that can't be opened is an error: kman never starts
// as though a GeoIP lock were checked when it can't be.
func openGeoIP(cfg Config) (*geoip.DB, error) {
	if !cfg.GeoIP.enabled() {
		return nil, nil
	}
	db, err := geoip.Open(cfg.GeoIP.CountryDB, cfg.GeoIP.ASNDB)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, fmt.Errorf("geoip: %w: download the GeoIP databases in Settings -> GeoIP (/ui/settings/geoip), or supply your own .mmdb files", err)
		}
		return nil, fmt.Errorf("geoip: %w", err)
	}
	return db, nil
}

func geoipOnlineMarkers(cfg Config) (countryMarker, asnMarker string) {
	dir := filepath.Join(cfg.DataDir, "geoip")
	return filepath.Join(dir, ".online-country"), filepath.Join(dir, ".online-asn")
}

// openGeoIPOnStartup opens configured GeoIP databases, or previously downloaded
// online DB-IP Lite files in <DataDir>/geoip/ marked by the web UI updater.
func openGeoIPOnStartup(cfg Config) (db *geoip.DB, countryPath, asnPath string, err error) {
	defCountry, defASN := geoipTargets(cfg)
	countryMarker, asnMarker := geoipOnlineMarkers(cfg)
	countryPath, asnPath = cfg.GeoIP.CountryDB, cfg.GeoIP.ASNDB
	if countryPath == "" {
		if _, err := os.Stat(countryMarker); err == nil {
			if _, err := os.Stat(defCountry); err == nil {
				countryPath = defCountry
			}
		}
	}
	if asnPath == "" {
		if _, err := os.Stat(asnMarker); err == nil {
			if _, err := os.Stat(defASN); err == nil {
				asnPath = defASN
			}
		}
	}
	if countryPath == "" && asnPath == "" {
		return nil, "", "", nil
	}
	db, err = geoip.Open(countryPath, asnPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, "", "", fmt.Errorf("geoip: %w: download the GeoIP databases in Settings -> GeoIP (/ui/settings/geoip), or supply your own .mmdb files", err)
		}
		return nil, "", "", fmt.Errorf("geoip: %w", err)
	}
	return db, countryPath, asnPath, nil
}

type countryChecker interface {
	HasCountries() bool
}

func hasCountries(db countryChecker) bool {
	return db != nil && db.HasCountries()
}

// errNoCountryDB is what a country lock is refused with when kman has no country database.
const errNoCountryDB = "allowed_countries needs a GeoIP country database, and this kman has none: " +
	"download GeoIP databases in Settings -> GeoIP (/ui/settings/geoip) (or set geoip.country_db in kman.yaml and restart kman), then set the policy again"

// normalizePolicy is policy.Normalize, and also refuses a country lock when db
// holds no countries to check it against: such a lock is refused where it is
// set, with what to do, and never stored to fail a request later.
func normalizePolicy(db countryChecker) func(raw []byte) (int, []byte, error) {
	return func(raw []byte) (int, []byte, error) {
		version, normalized, err := policy.Normalize(raw)
		if err != nil {
			return 0, nil, err
		}
		p, err := policy.Parse(string(normalized))
		if err != nil {
			return 0, nil, err
		}
		if len(p.AllowedCountries) > 0 && !hasCountries(db) {
			return 0, nil, errors.New("the policy: " + errNoCountryDB)
		}
		return version, normalized, nil
	}
}

// checkCountryLocks refuses to start kman with keys locked to countries and no
// country database, as when geoip was taken out of kman.yaml after the locks
// were set. The gateway would refuse those keys' requests; stopping says why
// before anyone sees a key fail.
func checkCountryLocks(snap *registry.Snapshot, db countryChecker) error {
	if hasCountries(db) {
		return nil
	}
	var ids []string
	for k := range snap.Keys() {
		if k.Compiled.CountryLocked() {
			ids = append(ids, k.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	slices.Sort(ids)
	return fmt.Errorf("these keys are locked to countries, and kman.yaml sets no geoip country_db to check them against: %s. "+
		"Download GeoIP databases in Settings -> GeoIP (/ui/settings/geoip) (or set geoip.country_db), or remove the country lock", strings.Join(ids, ", "))
}
