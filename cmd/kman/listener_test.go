package main

import (
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"syscall"
	"testing"
)

// The security review, finding S-1: a listener that never gives up on an idle
// or half-sent connection can be filled with them. Both listeners bound how long
// a head takes and how long a kept-alive connection may sit idle. (A request's
// body has its own bounds, in the gateway.)
func TestBothListenersBoundASlowOrIdleConnection(t *testing.T) {
	cfg := Config{ProxyListen: "127.0.0.1:0", AdminListen: "127.0.0.1:0"}
	ls, err := listen(cfg, dashboardPlan{}, slog.New(slog.DiscardHandler), http.NotFoundHandler(), http.NotFoundHandler())
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range ls {
		l.l.Close()
		if l.srv.ReadHeaderTimeout <= 0 || l.srv.IdleTimeout <= 0 {
			t.Errorf("%s listener: ReadHeaderTimeout %v, IdleTimeout %v: want both set", l.name, l.srv.ReadHeaderTimeout, l.srv.IdleTimeout)
		}
		// The admin and dashboard listener bounds a body too (#170); the proxy's bodies have their own bounds.
		if (l.name != "proxy") != (l.srv.ReadTimeout > 0) {
			t.Errorf("%s listener: ReadTimeout %v", l.name, l.srv.ReadTimeout)
		}
		if l.srv.MaxHeaderBytes <= 0 || l.srv.MaxHeaderBytes > 1<<20 {
			t.Errorf("%s listener: MaxHeaderBytes %d", l.name, l.srv.MaxHeaderBytes)
		}
	}
}

func TestDashboardBindsBothLoopbackAddresses(t *testing.T) {
	log := slog.New(slog.DiscardHandler)
	cfg := Config{ProxyListen: "127.0.0.1:0", AdminListen: "127.0.0.1:0"}
	plan, err := cfg.planDashboard()
	if err != nil {
		t.Fatal(err)
	}
	ls, err := listen(cfg, plan, log, http.NotFoundHandler(), http.NotFoundHandler())
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		for _, l := range ls {
			l.l.Close()
		}
	}()
	_, port, _ := net.SplitHostPort(ls[1].l.Addr().String())
	for _, host := range []string{"127.0.0.1", "::1"} {
		addr := net.JoinHostPort(host, port)
		c, err := net.Dial("tcp", addr)
		if err != nil {
			probe, probeErr := net.Listen("tcp", net.JoinHostPort(host, "0"))
			if host == "::1" && probeErr != nil {
				t.Skipf("IPv6 loopback unavailable: %v", probeErr)
			}
			if probe != nil {
				probe.Close()
			}
			t.Fatalf("dashboard did not hold %s: %v", addr, err)
		}
		c.Close()
		cfg.AdminListen = net.JoinHostPort("127.0.0.1", port)
		plan, err = cfg.planDashboard()
		if err != nil {
			t.Fatal(err)
		}
		if host == "::1" {
			ls[1].l.Close()
		}
		blocked, err := listen(cfg, plan, log, http.NotFoundHandler(), http.NotFoundHandler())
		if err == nil || !strings.Contains(err.Error(), addr) {
			for _, l := range blocked {
				l.l.Close()
			}
			t.Fatalf("occupied %s: %v", addr, err)
		}
	}
}

// Another spelling of an address the dashboard always binds is not another one.
func TestDashboardBindsEachLoopbackAddressOnce(t *testing.T) {
	for _, addr := range []string{"[0:0:0:0:0:0:0:1]:0", "[::ffff:127.0.0.1]:0"} {
		cfg := Config{ProxyListen: "127.0.0.1:0", AdminListen: addr}
		plan, err := cfg.planDashboard()
		if err != nil {
			t.Fatal(err)
		}
		ls, err := listen(cfg, plan, slog.New(slog.DiscardHandler), http.NotFoundHandler(), http.NotFoundHandler())
		if err != nil {
			t.Errorf("%s: %v", addr, err)
			continue
		}
		for _, l := range ls {
			l.l.Close()
		}
		if len(ls) > 3 {
			t.Errorf("%s: bound %d listeners, want the proxy and at most two for the admin API", addr, len(ls))
		}
	}
}

// A dashboard on a port the system chooses (the demo's) must hold that port on
// both loopback addresses. When something else holds it on [::1], the system
// is asked for another.
func TestDashboardOnAChosenPortLooksForOneFreeOnBothLoopbackAddresses(t *testing.T) {
	var tried []string
	real := listenTCP
	listenTCP = func(addr string) (net.Listener, error) {
		if host, _, _ := net.SplitHostPort(addr); host == "::1" && len(tried) == 0 {
			tried = append(tried, addr)
			return nil, &net.OpError{Op: "listen", Err: &os.SyscallError{Syscall: "bind", Err: syscall.EADDRINUSE}}
		}
		return real(addr)
	}
	t.Cleanup(func() { listenTCP = real })
	cfg := Config{ProxyListen: "127.0.0.1:0", AdminListen: "127.0.0.1:0"}
	plan, err := cfg.planDashboard()
	if err != nil {
		t.Fatal(err)
	}
	ls, err := listen(cfg, plan, slog.New(slog.DiscardHandler), http.NotFoundHandler(), http.NotFoundHandler())
	if err != nil {
		t.Fatalf("a port taken on ::1 failed the listen instead of choosing another: %v", err)
	}
	defer func() {
		for _, l := range ls {
			l.l.Close()
		}
	}()
	if len(tried) == 0 {
		t.Fatal("the test never made ::1 busy")
	}
	var ports []string
	for _, l := range ls[1:] {
		_, port, _ := net.SplitHostPort(l.l.Addr().String())
		ports = append(ports, port)
	}
	if len(ports) == 2 && ports[0] != ports[1] {
		t.Errorf("the dashboard holds %v: one port for both addresses is the rule", ports)
	}
	_, busy, _ := net.SplitHostPort(tried[0])
	if len(ports) > 0 && ports[0] == busy {
		t.Errorf("the dashboard kept port %s, which another process held on ::1", busy)
	}
}
