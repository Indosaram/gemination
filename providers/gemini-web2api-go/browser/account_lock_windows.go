package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

func tryBrowserAccountLock(path string) (*os.File, error) {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	// Zero sharing permits exactly one open handle across gateway processes.
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil, syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		const sharingViolation = syscall.Errno(32)
		if errors.Is(err, sharingViolation) {
			return nil, errDriverBusy
		}
		return nil, err
	}
	return os.NewFile(uintptr(handle), path), nil
}

func startWithAccountLock(cmd *exec.Cmd, lease *os.File) error {
	process, err := syscall.GetCurrentProcess()
	if err != nil {
		return err
	}
	var childHandle syscall.Handle
	err = syscall.DuplicateHandle(process, syscall.Handle(lease.Fd()), process, &childHandle, 0, true, syscall.DUPLICATE_SAME_ACCESS)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(childHandle)
	cmd.SysProcAttr = &syscall.SysProcAttr{AdditionalInheritedHandles: []syscall.Handle{childHandle}}
	return cmd.Start()
}
