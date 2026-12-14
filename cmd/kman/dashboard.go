package main

import (
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"syscall"

	"github.com/kiranscript/kman/internal/dashboard"
)

type dashboardPlan struct {
	addr   string
	tls    ListenerTLS
	shared bool
	origin dashboard.Origin
}

func (d dashboardPlan) name() string {
	if d.shared {
		return "admin"
	}
	return "dashboard"
}

func (c Config) planDashboard() (dashboardPlan, error) {
	if c.Dashboard.Disabled {
		return dashboardPlan{}, nil
	}
	d := dashboardPlan{addr: c.AdminListen, tls: c.TLS.Admin, shared: true}
	if strings.HasPrefix(c.AdminListen, unixPrefix) {
		d = dashboardPlan{addr: c.DashboardListen, tls: c.TLS.Dashboard}
		if d.addr == "" {
			return d, nil
		}
	}
	if c.Dashboard.URL != "" || d.tls.enabled() {
		origin, err := dashboard.ParseOrigin(c.Dashboard.URL, d.tls.enabled())
		if err != nil {
			return dashboardPlan{}, err
		}
		d.origin = origin
	}
	return d, nil
}

func appendDashboardListeners(ls []*listener, d dashboardPlan, handler http.Handler, log *slog.Logger) ([]*listener, error) {
	_, port, _ := net.SplitHostPort(d.addr)
	// A port the system chooses is free on the first address, and may not be on
	// the second. Another is chosen then, a few times over.
	attempts := 1
	if port == "0" {
		attempts = 10
	}
	for ; ; attempts-- {
		bound, err := bindDashboardListeners(d, handler, log)
		if err == nil {
			return append(ls, bound...), nil
		}
		if attempts <= 1 || !errors.Is(err, syscall.EADDRINUSE) {
			return ls, err
		}
	}
}

// bindDashboardListeners binds the dashboard's listeners, or closes what it
// bound and fails.
func bindDashboardListeners(d dashboardPlan, handler http.Handler, log *slog.Logger) (bound []*listener, err error) {
	host, port, _ := net.SplitHostPort(d.addr)
	hosts := []string{host}
	if isLoopback(host) {
		hosts = []string{"127.0.0.1", "::1"}
		// Compare addresses, not spellings: 0:0:0:0:0:0:0:1 is ::1, and binding
		// it twice would fail. localhost does not parse and adds nothing.
		if ip, err := netip.ParseAddr(host); err == nil {
			if a := ip.Unmap().WithZone("").String(); !slices.Contains(hosts, a) {
				hosts = append(hosts, host)
			}
		}
	}
	defer func() {
		if err != nil {
			for _, l := range bound {
				l.l.Close()
			}
			bound = nil
		}
	}()
	for _, h := range hosts {
		l, err := newListener(d.name(), net.JoinHostPort(h, port), d.tls, handler, log)
		if err != nil {
			if h == "::1" && (errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.EAFNOSUPPORT) ||
				errors.Is(err, syscall.EPROTONOSUPPORT)) {
				continue
			}
			return bound, err
		}
		bound = append(bound, l)
		_, port, _ = net.SplitHostPort(l.l.Addr().String())
	}
	return bound, nil
}

// resolveDashboardOrigin returns the canonical dashboard origin for a planned
// dashboard configuration, falling back to KMAN_ADMIN_URL when the configured
// listener port is ephemeral ("0").
func resolveDashboardOrigin(dash dashboardPlan, adminURLEnv string) (dashboard.Origin, error) {
	if dash.addr == "" {
		return dashboard.Origin{}, errors.New("the dashboard is disabled in configuration")
	}
	if dash.origin.Host != "" {
		return dash.origin, nil
	}
	_, port, err := net.SplitHostPort(dash.addr)
	if err != nil {
		return dashboard.Origin{}, err
	}
	if (port == "" || port == "0") && adminURLEnv != "" && !strings.HasPrefix(adminURLEnv, unixPrefix) {
		if u, uerr := url.Parse(adminURLEnv); uerr == nil && u.Port() != "" {
			port = u.Port()
		}
	}
	if port == "" || port == "0" {
		return dashboard.Origin{}, errors.New("cannot determine dashboard port when listen address uses port 0; configure a fixed port or set KMAN_ADMIN_URL")
	}
	return dashboard.ParseOrigin("http://kman.localhost:"+port, false)
}
