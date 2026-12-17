package store

import (
	"errors"
	"os"
	"strings"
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

var (
	kernel32              = syscall.NewLazyDLL("kernel32.dll")
	lockFileEx            = kernel32.NewProc("LockFileEx")
	reopenFile            = kernel32.NewProc("ReOpenFile")
	ntdll                 = syscall.NewLazyDLL("ntdll.dll")
	ntSetInformationFile  = ntdll.NewProc("NtSetInformationFile")
	rtlNtStatusToDosError = ntdll.NewProc("RtlNtStatusToDosError")
)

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

// 与 os.Root.Rename 使用相同的目录相对重命名方式，但不允许替换已有文件。
func publishNew(root *os.Root, f *os.File, _ string, name string) error {
	// 重命名需要 DELETE 权限。沿用已打开的临时文件，避免重新按路径定位。
	const deleteAccess = 0x00010000
	h, _, err := reopenFile.Call(f.Fd(), deleteAccess, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, 0)
	closeErr := f.Close()
	if syscall.Handle(h) == syscall.InvalidHandle {
		return os.NewSyscallError("ReOpenFile", err)
	}
	defer syscall.CloseHandle(syscall.Handle(h))
	if closeErr != nil {
		return closeErr
	}

	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	// 原生接口不经过 os.Root 的路径检查，只接受本应用生成的文件名。
	id, ok := strings.CutSuffix(name, ".json")
	if !ok || !validID.MatchString(id) {
		return errors.New("存档文件名无效")
	}
	const fileRenameInformation = 10
	var info struct {
		ReplaceIfExists bool
		RootDirectory   syscall.Handle
		FileNameLength  uint32
		FileName        [syscall.MAX_PATH]uint16
	}
	path, err := syscall.UTF16FromString(name)
	if err != nil {
		return err
	}
	if len(path) > len(info.FileName) {
		return errors.New("存档文件名过长")
	}
	info.RootDirectory = syscall.Handle(dir.Fd())
	info.FileNameLength = uint32((len(path) - 1) * 2)
	copy(info.FileName[:], path)
	var ioStatus [2]uintptr
	status, _, _ := ntSetInformationFile.Call(h, uintptr(unsafe.Pointer(&ioStatus)),
		uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), fileRenameInformation)
	if status != 0 {
		code, _, _ := rtlNtStatusToDosError.Call(status)
		return os.NewSyscallError("NtSetInformationFile", syscall.Errno(code))
	}
	return nil
}
