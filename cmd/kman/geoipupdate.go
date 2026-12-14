package main

import (
	"bufio"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/kiranscript/kman/internal/policy/geoip"
)

// defaultGeoIPSource is where online GeoIP updates download DB-IP Lite from
// when the operator requests an update from the dashboard (ADR 0008).
const defaultGeoIPSource = "https://download.db-ip.com/free"

// geoipMaxSize is the most a database may unpack to. DB-IP Lite's are tens of
// megabytes; the cap stops a wrong URL from filling the disk.
const geoipMaxSize = 512 << 20

// geoipTimeout is how long one download may take.
const geoipTimeout = 10 * time.Minute

// geoipDownload is one database to fetch: the DB-IP file, and where it goes.
type geoipDownload struct {
	name string // as DB-IP names it, without the month
	dest string
	tmp  string
}

func geoipTargets(cfg Config) (countryDest, asnDest string) {
	countryDest = cfg.GeoIP.CountryDB
	if countryDest == "" {
		countryDest = filepath.Join(cfg.DataDir, "geoip", "dbip-country-lite.mmdb")
	}
	asnDest = cfg.GeoIP.ASNDB
	if asnDest == "" {
		asnDest = filepath.Join(cfg.DataDir, "geoip", "dbip-asn-lite.mmdb")
	}
	return countryDest, asnDest
}

// downloadGeoIP downloads, unpacks, and validates DB-IP Lite country and ASN
// databases into staging files beside their destinations before atomically
// replacing them.
func downloadGeoIP(ctx context.Context, client *http.Client, source, countryDest, asnDest string, now time.Time) error {
	downloads := []*geoipDownload{
		{name: "dbip-country-lite", dest: countryDest},
		{name: "dbip-asn-lite", dest: asnDest},
	}
	defer func() {
		for _, d := range downloads {
			if d.tmp != "" {
				os.Remove(d.tmp)
			}
		}
	}()
	// Every download lands in a temporary file beside its destination first, so
	// that a failed one leaves the databases in use as they were.
	for _, d := range downloads {
		if err := d.fetch(ctx, client, source, now); err != nil {
			return err
		}
	}
	for _, d := range downloads {
		if err := os.Rename(d.tmp, d.dest); err != nil {
			return fmt.Errorf("replacing %s: %w (on Windows, stop kman serve first: it holds the file open)", d.dest, err)
		}
		d.tmp = ""
		_ = os.Chtimes(d.dest, now, now)
	}
	return nil
}

// fetch downloads the database of this month, or of last month while DB-IP has
// not published this month's, and leaves it, checked, in d.tmp.
func (d *geoipDownload) fetch(ctx context.Context, client *http.Client, source string, now time.Time) error {
	var lastErr error
	for _, month := range []time.Time{now, now.AddDate(0, -1, 0)} {
		url := fmt.Sprintf("%s/%s-%s.mmdb.gz", trimSlash(source), d.name, month.Format("2006-01"))
		err := d.download(ctx, client, url)
		if err == nil {
			return nil
		}
		var missing *notPublishedError
		if !errors.As(err, &missing) {
			return err
		}
		lastErr = err
	}
	return lastErr
}

func trimSlash(s string) string {
	for len(s) > 0 && s[len(s)-1] == '/' {
		s = s[:len(s)-1]
	}
	return s
}

// notPublishedError is a 404: that month's file is not there.
type notPublishedError struct{ url string }

func (e *notPublishedError) Error() string { return e.url + " is not published (404)" }

func (d *geoipDownload) download(ctx context.Context, client *http.Client, url string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("downloading %s: %w", url, err)
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return &notPublishedError{url}
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("downloading %s: %s", url, resp.Status)
	}
	if err := os.MkdirAll(filepath.Dir(d.dest), 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(d.dest), filepath.Base(d.dest)+".tmp*")
	if err != nil {
		return err
	}
	d.tmp = f.Name()
	if err := unpack(f, resp.Body); err != nil {
		f.Close()
		return fmt.Errorf("downloading %s: %w", url, err)
	}
	if err := f.Chmod(0o644); err != nil && !errors.Is(err, os.ErrPermission) {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	// A page, or a file cut short, is not a database; find out here, not at the
	// next start.
	db, err := geoip.Open(d.tmp, "")
	if err != nil {
		return fmt.Errorf("downloading %s: %w", url, err)
	}
	return db.Close()
}

// unpack copies a download to w, unpacking it when it is gzip, which is how DB-IP
// serves it, and refusing more than geoipMaxSize.
func unpack(w io.Writer, r io.Reader) error {
	br := bufio.NewReader(r)
	src := io.Reader(br)
	if magic, _ := br.Peek(2); len(magic) == 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		zr, err := gzip.NewReader(br)
		if err != nil {
			return err
		}
		defer zr.Close()
		src = zr
	}
	n, err := io.Copy(w, io.LimitReader(src, geoipMaxSize+1))
	if err != nil {
		return err
	}
	if n > geoipMaxSize {
		return fmt.Errorf("the file is over %d MiB, which no GeoIP database is", geoipMaxSize>>20)
	}
	return nil
}
