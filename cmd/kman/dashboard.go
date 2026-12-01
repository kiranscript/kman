package main

import (
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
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
	for _, h := range hosts {
		l, err := newListener(d.name(), net.JoinHostPort(h, port), d.tls, handler, log)
		if err != nil {
			if h == "::1" && (errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.EAFNOSUPPORT) ||
				errors.Is(err, syscall.EPROTONOSUPPORT)) {
				continue
			}
			return ls, err
		}
		ls = append(ls, l)
		_, port, _ = net.SplitHostPort(l.l.Addr().String())
	}
	return ls, nil
}
