//go:build windows

package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"unicode/utf16"
)

func runPlatformService(ctx context.Context, opts serviceOptions, s *sys) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	opts.exePath = exe
	plan, err := buildServicePlan("windows", opts)
	if err != nil {
		return err
	}
	if opts.action == "install" && plan.manager == "schtasks" {
		tmp, err := os.CreateTemp("", "kman-task-*.xml")
		if err != nil {
			return err
		}
		tmpPath := tmp.Name()
		defer os.Remove(tmpPath)
		// Task Scheduler expects UTF-16LE with BOM for XML import.
		u16 := utf16.Encode([]rune(plan.unitContent))
		if _, err := tmp.Write([]byte{0xFF, 0xFE}); err != nil {
			tmp.Close()
			return err
		}
		for _, v := range u16 {
			var b [2]byte
			binary.LittleEndian.PutUint16(b[:], v)
			if _, err := tmp.Write(b[:]); err != nil {
				tmp.Close()
				return err
			}
		}
		if err := tmp.Close(); err != nil {
			return err
		}
		for i := range plan.commands {
			for j := range plan.commands[i].args {
				if plan.commands[i].args[j] == "{{XML}}" {
					plan.commands[i].args[j] = tmpPath
				}
			}
		}
	}
	if err := runServiceCommands(ctx, s, plan.commands, opts.action == "status"); err != nil {
		return err
	}
	if opts.action != "status" {
		fmt.Fprintf(s.stdout, "Windows %s %s: %s completed.\n", plan.manager, plan.serviceID, opts.action)
	}
	return nil
}
