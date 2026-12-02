//go:build darwin || linux || freebsd || openbsd || netbsd || dragonfly

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

func tryBrowserAccountLock(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errDriverBusy
		}
		return nil, err
	}
	return file, nil
}

func startWithAccountLock(cmd *exec.Cmd, lease *os.File) error {
	// flock belongs to the open file description shared by these descriptors.
	cmd.ExtraFiles = []*os.File{lease}
	return cmd.Start()
}
