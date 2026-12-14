//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
)

func runPlatformService(ctx context.Context, opts serviceOptions, s *sys) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	opts.exePath = exe
	plan, err := buildServicePlan("linux", opts)
	if err != nil {
		return err
	}
	switch opts.action {
	case "install":
		if err := writeServiceFile(plan.unitPath, plan.unitContent, plan.unitMode); err != nil {
			return err
		}
		if err := runServiceCommands(ctx, s, plan.commands, false); err != nil {
			return err
		}
		fmt.Fprintf(s.stdout, "Installed systemd unit %s (%s).\n", plan.unitPath, plan.serviceID)
		return nil
	case "uninstall":
		if err := runServiceCommands(ctx, s, plan.commands[:1], false); err != nil {
			return err
		}
		if err := os.Remove(plan.unitPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := runServiceCommands(ctx, s, plan.commands[1:], false); err != nil {
			return err
		}
		fmt.Fprintf(s.stdout, "Uninstalled systemd unit %s.\n", plan.serviceID)
		return nil
	case "status":
		out, err := execServiceCmd(ctx, s, plan.commands[0])
		if len(out) > 0 {
			_, _ = s.stdout.Write(out)
		}
		if err != nil {
			if _, statErr := os.Stat(plan.unitPath); errors.Is(statErr, os.ErrNotExist) {
				return fmt.Errorf("service %s is not installed", plan.serviceID)
			}
		}
		return nil
	default:
		if err := runServiceCommands(ctx, s, plan.commands, true); err != nil {
			return err
		}
		fmt.Fprintf(s.stdout, "Service %s: %s completed.\n", plan.serviceID, opts.action)
		return nil
	}
}
