//go:build !linux && !darwin && !windows

package main

import (
	"context"
	"fmt"
	"runtime"
)

func runPlatformService(_ context.Context, _ serviceOptions, _ *sys) error {
	return fmt.Errorf("kman service is not supported on %s", runtime.GOOS)
}
