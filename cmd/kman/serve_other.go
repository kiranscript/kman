//go:build !windows

package main

import (
	"context"
	"log/slog"

	"github.com/kiranscript/kman/internal/vault"
)

func runServe(ctx context.Context, s *sys, log *slog.Logger, configDir string, opts vault.Options) error {
	return serve(ctx, s, log, configDir, opts)
}
