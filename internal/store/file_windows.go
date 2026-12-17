package store

import (
	"os"
	"syscall"
	"unsafe"
)

func isLink(info os.FileInfo) bool {
	return info.Sys().(*syscall.Win32FileAttributeData).FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func singleLink(f *os.File, _ os.FileInfo) bool {
	var info syscall.ByHandleFileInformation
	return syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info) == nil && info.NumberOfLinks == 1
}

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lock(f *os.File) error {
	// 锁定数据末尾以外的一字节，避免阻止列档和读取。关闭句柄时自动释放。
	const exclusiveFailImmediately = 0x2 | 0x1
	overlap := syscall.Overlapped{Offset: maxSize + 1}
	ok, _, err := lockFileEx.Call(f.Fd(), exclusiveFailImmediately, 0, 1, 0, uintptr(unsafe.Pointer(&overlap)))
	if ok == 0 {
		return err
	}
	return nil
}
