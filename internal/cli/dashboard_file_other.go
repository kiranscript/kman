//go:build !windows

package cli

import "os"

func createDashboardForwardFile(dir string) (*os.File, error) {
	return os.CreateTemp(dir, forwardPrefix+"*.html") // 0600 before the link is written
}
