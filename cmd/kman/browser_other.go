//go:build !windows

package main

import "os"

func createForwardFile(dir string) (*os.File, error) {
	return os.CreateTemp(dir, forwardPrefix+"*.html") // 0600 before the URL is written
}
