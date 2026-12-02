package main

import (
	"strings"
	"testing"
)

func TestDashboardConfigAcceptsTheURLAndOffSwitch(t *testing.T) {
	for _, tc := range []struct {
		yaml     string
		url      string
		disabled bool
	}{
		{"", "", false},
		{"dashboard:\n  url: https://kman.example.com\n", "https://kman.example.com", false},
		{"dashboard: false\n", "", true},
		{"dashboard: true\n", "", false},
	} {
		c, err := loadConfig(writeConfig(t, goodConfig+tc.yaml), noEnv)
		if err != nil || c.Dashboard.URL != tc.url || c.Dashboard.Disabled != tc.disabled {
			t.Errorf("dashboard from %q: %+v, %v", tc.yaml, c.Dashboard, err)
		}
	}
	_, err := loadConfig(writeConfig(t, goodConfig+"dashboard:\n  wrong: true\n"), noEnv)
	if err == nil {
		t.Error("dashboard accepted an unknown setting")
	}
}

func TestDashboardURLMisconfigurationLeavesAdminEnabled(t *testing.T) {
	for _, raw := range []string{"ftp://kman.example.com", "http://kman.example.com", "http://u:p@127.0.0.1", "https://kman.example.com/ui"} {
		c, err := loadConfig(writeConfig(t, goodConfig+"dashboard:\n  url: "+raw+"\n"), noEnv)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := c.planDashboard(); err == nil {
			t.Errorf("dashboard available at invalid URL %q", raw)
		}
	}
}

func TestDashboardTrustedProxiesAreTheDashboardsOwn(t *testing.T) {
	c, err := loadConfig(writeConfig(t, goodConfig+"trusted_proxies:\n  - 127.0.0.1\n"), noEnv)
	if err != nil {
		t.Fatal(err)
	}
	if got := c.dashboardTrustedProxies(); len(got) != 0 {
		t.Errorf("the proxy listener's trusted_proxies trusted for the dashboard: %v", got)
	}
	c, err = loadConfig(writeConfig(t, goodConfig+"dashboard:\n  url: https://kman.example.com\n  trusted_proxies:\n    - 10.0.0.0/8\n    - 127.0.0.1\n"), noEnv)
	if err != nil {
		t.Fatal(err)
	}
	if got := c.dashboardTrustedProxies(); len(got) != 2 || got[0].String() != "10.0.0.0/8" || got[1].String() != "127.0.0.1/32" {
		t.Errorf("dashboard.trusted_proxies = %v", got)
	}
	if c.Dashboard.URL != "https://kman.example.com" {
		t.Errorf("dashboard.url = %q", c.Dashboard.URL)
	}
	raw, err := c.marshal()
	if err != nil || !strings.Contains(string(raw), "10.0.0.0/8") {
		t.Errorf("dashboard.trusted_proxies lost on write: %s, %v", raw, err)
	}
}

func TestDashboardTrustedProxiesMustBeAddressesOrNetworks(t *testing.T) {
	_, err := loadConfig(writeConfig(t, goodConfig+"dashboard:\n  trusted_proxies:\n    - not-an-address\n"), noEnv)
	if err == nil || !strings.Contains(err.Error(), "dashboard.trusted_proxies") {
		t.Errorf("a bad dashboard.trusted_proxies entry: %v", err)
	}
}
