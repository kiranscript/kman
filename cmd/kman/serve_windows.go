//go:build windows

package main

import (
	"context"
	"log/slog"

	"golang.org/x/sys/windows/svc"

	"github.com/kiranscript/kman/internal/vault"
)

func runServe(ctx context.Context, s *sys, log *slog.Logger, configDir string, opts vault.Options) error {
	isWinSvc, err := svc.IsWindowsService()
	if err != nil || !isWinSvc {
		return serve(ctx, s, log, configDir, opts)
	}
	handler := &winServiceHandler{
		ctx:       ctx,
		sys:       s,
		log:       log,
		configDir: configDir,
		opts:      opts,
	}
	return svc.Run("kman", handler)
}

type winServiceHandler struct {
	ctx       context.Context
	sys       *sys
	log       *slog.Logger
	configDir string
	opts      vault.Options
}

func (h *winServiceHandler) Execute(_ []string, r <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	const accepted = svc.AcceptStop | svc.AcceptShutdown
	changes <- svc.Status{State: svc.StartPending}

	svcCtx, cancel := context.WithCancel(h.ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- serve(svcCtx, h.sys, h.log, h.configDir, h.opts)
	}()

	changes <- svc.Status{State: svc.Running, Accepts: accepted}
	for {
		select {
		case err := <-done:
			changes <- svc.Status{State: svc.StopPending}
			if err != nil {
				h.log.Error("windows service stopped with error", "err", err)
				return false, 1
			}
			return false, 0
		case req := <-r:
			switch req.Cmd {
			case svc.Interrogate:
				changes <- req.CurrentStatus
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending}
				cancel()
				err := <-done
				if err != nil {
					h.log.Error("windows service shutdown error", "err", err)
					return false, 1
				}
				return false, 0
			}
		}
	}
}
