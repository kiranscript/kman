package main

import (
	"bytes"
	"compress/gzip"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/policy/geoip"
	"github.com/kiranscript/kman/internal/policy/geoip/geoiptest"
)

// dbipFake serves DB-IP's download layout from memory and records the requests.
type dbipFake struct {
	*httptest.Server
	mu    sync.Mutex
	files map[string][]byte // by path, as served
	asked []string
}

func newDBIPFake(t *testing.T) *dbipFake {
	t.Helper()
	f := &dbipFake{files: map[string][]byte{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.asked = append(f.asked, r.URL.Path)
		body, ok := f.files[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Write(body)
	}))
	t.Cleanup(f.Close)
	return f
}

func gz(t *testing.T, b []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	w := gzip.NewWriter(&out)
	w.Write(b)
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func readFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// serveBoth publishes a country and an ASN database for a month, as DB-IP does.
func (f *dbipFake) serveBoth(t *testing.T, month string) (country, asn []byte) {
	t.Helper()
	dir := t.TempDir()
	country = readFile(t, geoiptest.Write(t, dir, "c.mmdb", "DBIP-Country-Lite", geoiptest.Range{Network: "203.0.113.0/24", Country: "US"}))
	asn = readFile(t, geoiptest.Write(t, dir, "a.mmdb", "DBIP-ASN-Lite", geoiptest.Range{Network: "203.0.113.0/24", ASN: 64500}))
	f.files["/free/dbip-country-lite-"+month+".mmdb.gz"] = gz(t, country)
	f.files["/free/dbip-asn-lite-"+month+".mmdb.gz"] = gz(t, asn)
	return country, asn
}

func TestDownloadGeoIPWritesDatabasesToConfiguredOrDefaultPaths(t *testing.T) {
	now := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	fake := newDBIPFake(t)
	country, asn := fake.serveBoth(t, "2026-11")
	dir := t.TempDir()
	cpath, apath := filepath.Join(dir, "geo", "c.mmdb"), filepath.Join(dir, "geo", "a.mmdb")

	if err := downloadGeoIP(t.Context(), fake.Client(), fake.URL+"/free", cpath, apath, now); err != nil {
		t.Fatalf("downloadGeoIP: %v", err)
	}
	if !bytes.Equal(readFile(t, cpath), country) || !bytes.Equal(readFile(t, apath), asn) {
		t.Error("the databases written are not the ones served, unpacked")
	}
	db, err := geoip.Open(cpath, apath)
	if err != nil {
		t.Fatalf("what was written does not open: %v", err)
	}
	defer db.Close()
	if fi, err := os.Stat(cpath); err == nil && fi.Mode().Perm()&0o022 != 0 && os.PathSeparator == '/' {
		t.Errorf("the database is writable by others: %v", fi.Mode())
	}

	dataDir := t.TempDir()
	defCountry, defASN := geoipTargets(Config{DataDir: dataDir})
	if err := downloadGeoIP(t.Context(), fake.Client(), fake.URL+"/free", defCountry, defASN, now); err != nil {
		t.Fatalf("downloadGeoIP default targets: %v", err)
	}
	if !bytes.Equal(readFile(t, filepath.Join(dataDir, "geoip", "dbip-country-lite.mmdb")), country) {
		t.Error("country DB not written to default data dir target")
	}
	if !bytes.Equal(readFile(t, filepath.Join(dataDir, "geoip", "dbip-asn-lite.mmdb")), asn) {
		t.Error("ASN DB not written to default data dir target")
	}
}

func TestDownloadGeoIPFallsBackToLastMonthBeforeThisMonthsIsOut(t *testing.T) {
	now := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	fake := newDBIPFake(t)
	country, _ := fake.serveBoth(t, "2026-10") // nothing for 2026-11
	cpath, apath := geoipTargets(Config{DataDir: t.TempDir()})
	if err := downloadGeoIP(t.Context(), fake.Client(), fake.URL+"/free", cpath, apath, now); err != nil {
		t.Fatalf("downloadGeoIP: %v", err)
	}
	if !bytes.Equal(readFile(t, cpath), country) {
		t.Error("the database is not last month's")
	}
}

func TestDownloadGeoIPAcceptsAnUncompressedDatabase(t *testing.T) {
	now := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	fake := newDBIPFake(t)
	country, _ := fake.serveBoth(t, "2026-11")
	fake.files["/free/dbip-country-lite-2026-11.mmdb.gz"] = country // mirror that unpacked it
	cpath, apath := geoipTargets(Config{DataDir: t.TempDir()})
	if err := downloadGeoIP(t.Context(), fake.Client(), fake.URL+"/free", cpath, apath, now); err != nil {
		t.Fatalf("downloadGeoIP: %v", err)
	}
	if !bytes.Equal(readFile(t, cpath), country) {
		t.Error("the database is not the one served")
	}
}

// A download that fails, or is not a database, leaves what was there alone.
func TestDownloadGeoIPKeepsOldDatabasesWhenDownloadFails(t *testing.T) {
	now := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	for name, tamper := range map[string]func(f *dbipFake){
		"the ASN database is missing": func(f *dbipFake) { delete(f.files, "/free/dbip-asn-lite-2026-11.mmdb.gz") },
		"a page, not a database": func(f *dbipFake) {
			f.files["/free/dbip-asn-lite-2026-11.mmdb.gz"] = gz(t, []byte("<html>rate limited</html>"))
		},
		"not even gzip": func(f *dbipFake) {
			f.files["/free/dbip-asn-lite-2026-11.mmdb.gz"] = []byte("<html>rate limited</html>")
		},
		"a cut-off download": func(f *dbipFake) {
			b := f.files["/free/dbip-asn-lite-2026-11.mmdb.gz"]
			f.files["/free/dbip-asn-lite-2026-11.mmdb.gz"] = b[:len(b)/2]
		},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newDBIPFake(t)
			fake.serveBoth(t, "2026-11")
			tamper(fake)
			dir := t.TempDir()
			cpath, apath := filepath.Join(dir, "c.mmdb"), filepath.Join(dir, "a.mmdb")
			os.WriteFile(cpath, []byte("old country"), 0o600)
			os.WriteFile(apath, []byte("old asn"), 0o600)

			if err := downloadGeoIP(t.Context(), fake.Client(), fake.URL+"/free", cpath, apath, now); err == nil {
				t.Fatal("downloadGeoIP succeeded on tampered response")
			}
			if string(readFile(t, cpath)) != "old country" || string(readFile(t, apath)) != "old asn" {
				t.Error("a failed update changed the databases in use")
			}
			if left, _ := filepath.Glob(filepath.Join(dir, "*.tmp*")); len(left) > 0 {
				t.Errorf("left behind: %v", left)
			}
		})
	}
}

// ADR 0008: without --source override it uses DB-IP's own HTTPS address.
func TestGeoIPUpdateGoesToDBIPUnlessToldOtherwise(t *testing.T) {
	if !strings.HasPrefix(defaultGeoIPSource, "https://download.db-ip.com/") {
		t.Errorf("defaultGeoIPSource = %q", defaultGeoIPSource)
	}
}
