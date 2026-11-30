package main

import "testing"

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
