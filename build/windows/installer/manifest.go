//go:build ignore

// 安装和卸载共用编译时清单，避免递归删除用户自选目录中的其他文件。
package main

import (
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

func main() {
	files := map[string]string{}
	dirs := map[string]bool{}
	add := func(src, dest string) {
		dest = filepath.ToSlash(dest)
		if !filepath.IsLocal(dest) || strings.ContainsAny(dest, "$\"\r\n*?") {
			log.Fatalf("无法打包路径 %q", dest)
		}
		files[dest] = filepath.ToSlash(src)
		for dir := filepath.Dir(dest); dir != "."; dir = filepath.Dir(dir) {
			dirs[filepath.ToSlash(dir)] = true
		}
	}

	for _, tree := range []struct{ src, dest string }{
		{"../../../templates", "templates"}, {"../../bin/ocr", "ocr"},
	} {
		root := filepath.Clean(tree.src)
		err := filepath.WalkDir(root, func(src string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() || tree.dest == "templates" && strings.EqualFold(filepath.Ext(src), ".pkf") {
				return nil
			}
			if !entry.Type().IsRegular() {
				return fmt.Errorf("打包资源不能是链接或特殊文件：%s", src)
			}
			rel, err := filepath.Rel(root, src)
			if err != nil {
				return err
			}
			add(src, filepath.Join(tree.dest, rel))
			return nil
		})
		if err != nil {
			log.Fatal(err)
		}
	}
	for _, pattern := range []string{"data/arcaea-catalog.json", "data/arcaea-backgrounds.json", "data/jackets/256/*.jpg", "data/backgrounds/960/*.jpg"} {
		matches, err := filepath.Glob(filepath.Join("../../..", pattern))
		if err != nil || len(matches) == 0 {
			log.Fatalf("缺少安装资源 %s", pattern)
		}
		for _, src := range matches {
			add(src, filepath.Join(filepath.Dir(pattern), filepath.Base(src)))
		}
	}

	var paths, folders []string
	for path := range files {
		paths = append(paths, path)
	}
	for dir := range dirs {
		folders = append(folders, dir)
	}
	sort.Strings(paths)
	sort.Strings(folders)
	var out strings.Builder
	// NSIS 的输入编码随构建机语言变化，显式使用 UTF-8 BOM。
	out.WriteString("\ufeff!macro CheckResourceDirs\n")
	for _, dir := range folders {
		fmt.Fprintf(&out, "  !insertmacro CheckDirectory \"$INSTDIR\\%s\"\n", dir)
	}
	out.WriteString("!macroend\n!macro CheckNewResources\n")
	for _, path := range paths {
		fmt.Fprintf(&out, "  IfFileExists \"$INSTDIR\\%s\" occupied\n", path)
	}
	out.WriteString("!macroend\n!macro InstallResources\n")
	last := ""
	for _, path := range paths {
		dir := filepath.ToSlash(filepath.Dir(path))
		if dir != last {
			fmt.Fprintf(&out, "  SetOutPath \"$INSTDIR\\%s\"\n", dir)
			last = dir
		}
		fmt.Fprintf(&out, "  File \"%s\"\n", files[path])
	}
	out.WriteString("!macroend\n!macro UninstallResources\n")
	for _, path := range paths {
		fmt.Fprintf(&out, "  Delete \"$INSTDIR\\%s\"\n", path)
	}
	for i := len(folders) - 1; i >= 0; i-- {
		fmt.Fprintf(&out, "  RMDir \"$INSTDIR\\%s\"\n", folders[i])
	}
	out.WriteString("!macroend\n")
	if err := os.WriteFile(os.Args[1], []byte(strings.ReplaceAll(out.String(), "/", "\\")), 0600); err != nil {
		log.Fatal(err)
	}
}
