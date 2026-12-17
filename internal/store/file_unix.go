//go:build linux || darwin

package store

import (
	"os"
	"syscall"
)

func isLink(info os.FileInfo) bool {
	return info.Mode()&os.ModeSymlink != 0
}

func singleLink(_ *os.File, info os.FileInfo) bool {
	return info.Sys().(*syscall.Stat_t).Nlink == 1
}

func lock(f *os.File) error {
	return syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
}

func publishNew(root *os.Root, f *os.File, temp, name string) error {
	if err := f.Close(); err != nil {
		return err
	}
	if err := root.Link(temp, name); err != nil {
		return err
	}
	return root.Remove(temp)
}
