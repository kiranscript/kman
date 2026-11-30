package dashboard

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// Origin is the dashboard's one browser-facing origin. Its port may differ
// from the listener's behind a TLS reverse proxy.
type Origin struct {
	url.URL
	port string
}

var dnsHost = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$`)

// ParseOrigin checks a configured dashboard.url. The caller supplies the
// default origin using the bound port when there is no TLS.
func ParseOrigin(raw string, listenerTLS bool) (Origin, error) {
	if raw == "" && listenerTLS {
		return Origin{}, errors.New("dashboard.url is required with listener TLS")
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Host == "" || u.Path != "" || u.ForceQuery || u.RawQuery != "" ||
		strings.Contains(raw, "#") || (u.Scheme != "https" && u.Scheme != "http") {
		return Origin{}, errors.New("dashboard.url must be an HTTP or HTTPS origin without a path, credentials, query or fragment")
	}
	host := u.Hostname()
	ip, ipErr := netip.ParseAddr(host)
	if (ipErr != nil && !dnsHost.MatchString(host)) || (ipErr == nil && ip.Zone() != "") ||
		(strings.HasPrefix(u.Host, "[") && !ip.Is6()) || strings.HasSuffix(u.Host, ":") {
		return Origin{}, errors.New("dashboard.url has an invalid host")
	}
	if u.Scheme == "http" && !loopbackHost(host) {
		return Origin{}, errors.New("dashboard.url requires HTTPS off loopback")
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 || strconv.FormatUint(n, 10) != port {
			return Origin{}, errors.New("dashboard.url has an invalid port")
		}
	} else {
		port = defaultPort(u.Scheme)
	}
	if ip.Is6() {
		host = ip.String()
		if ip.Is4In6() {
			// Browsers serialize mapped addresses as hexadecimal IPv6 groups.
			v := ip.As16()
			host = fmt.Sprintf("::ffff:%x:%x", binary.BigEndian.Uint16(v[12:14]), binary.BigEndian.Uint16(v[14:16]))
		}
		if u.Port() != "" {
			u.Host = net.JoinHostPort(host, port)
		} else {
			u.Host = "[" + host + "]"
		}
	}
	return Origin{URL: *u, port: port}, nil
}

func defaultPort(scheme string) string {
	if scheme == "https" {
		return "443"
	}
	return "80"
}

func loopbackHost(host string) bool {
	host = strings.ToLower(host)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

func hostPort(authority, scheme string) (host, port string) {
	host, port, err := net.SplitHostPort(authority)
	if err == nil {
		return host, port
	}
	return strings.TrimSuffix(strings.TrimPrefix(authority, "["), "]"), defaultPort(scheme)
}

func (o Origin) matches(authority string) bool {
	// Match the complete authority, allowing a missing scheme-default port.
	expected := o.Host
	if o.port == defaultPort(o.Scheme) {
		expected = strings.TrimSuffix(expected, ":"+o.port)
		return strings.EqualFold(authority, expected) || strings.EqualFold(authority, expected+":"+o.port)
	}
	return strings.EqualFold(authority, expected)
}

// matchesOrigin checks the scheme as well as the authority. An HTTPS reverse
// proxy can use HTTP upstream, so the browser's Origin proves the POST's scheme
// when TLS was terminated before it reached kman.
func (o Origin) matchesOrigin(raw string) bool {
	from, err := ParseOrigin(raw, false)
	return err == nil && from.Scheme == o.Scheme && o.matches(from.Host)
}

func (o Origin) cookieName() string {
	if o.Scheme == "https" {
		return "__Host-kman_session_" + o.port
	}
	return "kman_session_" + o.port
}
