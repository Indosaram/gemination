package main

import (
	"errors"
	"os"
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
