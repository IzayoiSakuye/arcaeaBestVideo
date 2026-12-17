// Package store 在可执行文件旁保存可继续编辑的分表。
package store

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"rhythm-game-bvideo/internal/resource"
	"rhythm-game-bvideo/internal/score"
)

const (
	directory = "b50_data"
	format    = "arcaea-best-video/project-v1"
	maxSize   = 16 << 20
	timestamp = "2006-01-02T15:04:05.000000000Z"
)

var validID = regexp.MustCompile(`^[0-9]{8}_[0-9]{6}_[0-9]{3}(_[1-9][0-9]{0,8})?$`)

type State struct {
	Project           *score.Project `json:"project"`
	Notes             []string       `json:"notes"`
	AcknowledgedNotes []int          `json:"acknowledged_notes"`
}

type Summary struct {
	ID         string `json:"id"`
	CreatedAt  string `json:"created_at"`
	UpdatedAt  string `json:"updated_at"`
	PlayerName string `json:"player_name"`
	SongCount  int    `json:"song_count"`
	Error      string `json:"error,omitempty"`
}

type Save struct {
	Summary  Summary `json:"summary"`
	Revision string  `json:"revision"`
	State    State   `json:"state"`
}

// 卸载器用文件头和文件名识别本应用的存档。
type document struct {
	Format    string    `json:"format"`
	ID        string    `json:"id"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
	State     State     `json:"state"`
}

func (d document) result(data []byte) Save {
	project := d.State.Project
	return Save{
		Summary: Summary{
			ID:         d.ID,
			CreatedAt:  d.CreatedAt.UTC().Format(timestamp),
			UpdatedAt:  d.UpdatedAt.UTC().Format(timestamp),
			PlayerName: project.Player.Name,
			SongCount:  len(project.Songs),
		},
		Revision: fmt.Sprintf("%x", sha256.Sum256(data)),
		State:    d.State,
	}
}

// 草稿允许空白行、待校对成绩和缺失素材，完整校验留给生成流程。
func (s State) check() error {
	if s.Project == nil || s.Project.SchemaVersion != score.SchemaVersion || len(s.Project.Songs) == 0 {
		return errors.New("缺少成绩条目或成绩版本不受支持")
	}
	for i, song := range s.Project.Songs {
		if song.Video == nil {
			continue
		}
		if song.Video.URL != "" {
			if _, err := resource.VideoURL(song.Video.URL); err != nil {
				return fmt.Errorf("第 %d 首需保留录像页面链接：%w", i+1, err)
			}
		}
		if temporaryMedia(song.Video.LocalPath) {
			return fmt.Errorf("第 %d 首不能用临时播放地址作为本地录像", i+1)
		}
	}
	for _, thought := range s.Project.Thoughts {
		if err := checkThought(thought); err != nil {
			return err
		}
	}
	if s.Project.Thought != nil {
		return checkThought(*s.Project.Thought)
	}
	return nil
}

func temporaryMedia(path string) bool {
	value := strings.ToLower(strings.TrimSpace(path))
	return strings.HasPrefix(value, "/preview/") || strings.Contains(value, "://") ||
		strings.HasPrefix(value, "blob:") || strings.HasPrefix(value, "data:")
}

func checkThought(thought score.Thought) error {
	if temporaryMedia(thought.Audio.Path) || thought.Image != nil && temporaryMedia(thought.Image.Path) {
		return errors.New("感想素材需要本地文件路径")
	}
	for _, page := range thought.Pages {
		for _, image := range page.Images {
			if temporaryMedia(image.Path) {
				return errors.New("感想装饰图需要本地文件路径")
			}
		}
	}
	return nil
}

func ExecutableDir() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return "", err
	}
	return filepath.Dir(exe), nil
}

func openDirectory() (*os.Root, error) {
	dir, err := ExecutableDir()
	if err != nil {
		return nil, fmt.Errorf("无法定位应用目录：%w", err)
	}
	parent, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	info, err := parent.Lstat(directory)
	if errors.Is(err, fs.ErrNotExist) {
		if err := parent.Mkdir(directory, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, fmt.Errorf("无法创建 %s，请检查安装目录写入权限后重试：%w", filepath.Join(parent.Name(), directory), err)
		}
		info, err = parent.Lstat(directory)
	}
	if err != nil {
		return nil, fmt.Errorf("无法访问 %s：%w", filepath.Join(parent.Name(), directory), err)
	}
	if !info.IsDir() || isLink(info) {
		return nil, fmt.Errorf("%s 必须是普通目录，不能使用链接", filepath.Join(parent.Name(), directory))
	}
	root, err := parent.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	actual, err := root.Stat(".")
	if err != nil || !os.SameFile(info, actual) {
		root.Close()
		return nil, errors.New("存档目录已改变，请重试")
	}
	return root, nil
}

func List() ([]Summary, error) {
	root, err := openDirectory()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, fmt.Errorf("读取存档目录 %s 失败：%w", root.Name(), err)
	}
	list := make([]Summary, 0)
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !validID.MatchString(id) {
			continue
		}
		save, err := read(root, id)
		if err != nil {
			list = append(list, Summary{ID: id, Error: err.Error()})
			continue
		}
		list = append(list, save.Summary)
	}
	sort.SliceStable(list, func(i, j int) bool {
		return list[i].UpdatedAt > list[j].UpdatedAt
	})
	return list, nil
}

func Load(id string) (Save, error) {
	root, err := openDirectory()
	if err != nil {
		return Save{}, err
	}
	defer root.Close()
	return read(root, id)
}

func openFile(root *os.Root, id string) (*os.File, error) {
	if !validID.MatchString(id) {
		return nil, errors.New("存档编号无效")
	}
	name := id + ".json"
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || isLink(info) {
		return nil, fmt.Errorf("%s 不是普通存档文件", name)
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	actual, err := f.Stat()
	if err != nil || !os.SameFile(info, actual) || !singleLink(f, actual) {
		f.Close()
		return nil, fmt.Errorf("%s 已改变或存在硬链接", name)
	}
	return f, nil
}

func read(root *os.Root, id string) (Save, error) {
	f, err := openFile(root, id)
	if err != nil {
		return Save{}, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxSize+1))
	if err != nil {
		return Save{}, err
	}
	if len(data) > maxSize {
		return Save{}, errors.New("存档超过 16 MiB")
	}
	var d document
	if err := json.Unmarshal(data, &d); err != nil {
		return Save{}, fmt.Errorf("存档损坏：%w", err)
	}
	if d.Format != format || d.ID != id || d.CreatedAt.IsZero() || d.UpdatedAt.IsZero() {
		return Save{}, errors.New("存档格式、版本或编号不匹配")
	}
	if err := d.State.check(); err != nil {
		return Save{}, err
	}
	return d.result(data), nil
}

func Create(state State) (Save, error) {
	if err := state.check(); err != nil {
		return Save{}, err
	}
	root, err := openDirectory()
	if err != nil {
		return Save{}, err
	}
	defer root.Close()
	now := time.Now()
	base := fmt.Sprintf("%s_%03d", now.Format("20060102_150405"), now.Nanosecond()/1e6)
	d := document{Format: format, ID: base, CreatedAt: now, UpdatedAt: now, State: state}
	for n := 1; n <= 1000; n++ {
		save, err := write(root, d, "")
		if !errors.Is(err, fs.ErrExist) {
			return save, err
		}
		d.ID = fmt.Sprintf("%s_%d", base, n)
	}
	return Save{}, errors.New("创建时间重名过多，请重试")
}

func Update(id, revision string, state State) (Save, error) {
	if err := state.check(); err != nil {
		return Save{}, err
	}
	root, err := openDirectory()
	if err != nil {
		return Save{}, err
	}
	defer root.Close()
	// 多实例同时编辑时，在锁内重新读取路径，防止替换已更新的文件。
	f, err := openFile(root, id)
	if err != nil {
		return Save{}, err
	}
	defer f.Close()
	if err := lock(f); err != nil {
		return Save{}, fmt.Errorf("存档正在使用或无法加锁，请重试：%w", err)
	}
	current, err := read(root, id)
	if err != nil {
		return Save{}, err
	}
	if current.Revision != revision {
		return Save{}, errors.New("存档已被其他程序修改，请保留当前编辑并另存或重新打开")
	}
	created, err := time.Parse(time.RFC3339Nano, current.Summary.CreatedAt)
	if err != nil {
		return Save{}, err
	}
	d := document{Format: format, ID: id, CreatedAt: created, UpdatedAt: time.Now(), State: state}
	return write(root, d, revision)
}

func write(root *os.Root, d document, revision string) (Save, error) {
	data, err := json.Marshal(d)
	if err != nil {
		return Save{}, err
	}
	if len(data) > maxSize {
		return Save{}, errors.New("存档超过 16 MiB")
	}
	name := d.ID + ".json"
	temp := "." + rand.Text() + ".part"
	f, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return Save{}, writeError(root, err)
	}
	defer func() {
		if temp != "" {
			root.Remove(temp)
		}
	}()
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if err != nil {
		f.Close()
		return Save{}, writeError(root, err)
	}
	if revision == "" {
		// 由平台实现关闭写句柄并排他建档，不能先查重再用 Rename 覆盖。
		if err := publishNew(root, f, temp, name); err != nil {
			return Save{}, publishError(root, err)
		}
	} else {
		if err := f.Close(); err != nil {
			return Save{}, writeError(root, err)
		}
		current, readErr := read(root, d.ID)
		if readErr != nil {
			return Save{}, readErr
		}
		if current.Revision != revision {
			return Save{}, errors.New("存档已发生变化，未覆盖原文件")
		}
		if err := root.Rename(temp, name); err != nil {
			return Save{}, writeError(root, err)
		}
	}
	temp = ""
	return d.result(data), nil
}

func publishError(root *os.Root, err error) error {
	switch {
	case errors.Is(err, fs.ErrExist):
		return err
	case errors.Is(err, errors.ErrUnsupported):
		return fmt.Errorf("%s 所在文件系统不支持安全建档，请将应用安装到其他可写的本地磁盘后重试：%w", root.Name(), err)
	case errors.Is(err, fs.ErrPermission):
		return fmt.Errorf("无法在 %s 完成建档，请检查目录的写入和重命名权限后重试：%w", root.Name(), err)
	default:
		return fmt.Errorf("无法在 %s 安全新建存档，请检查文件占用后重试，或选择其他可写的本地安装目录：%w", root.Name(), err)
	}
}

func writeError(root *os.Root, err error) error {
	if errors.Is(err, errors.ErrUnsupported) {
		return fmt.Errorf("%s 所在文件系统不支持所需的写入操作，请选择其他可写的本地安装目录后重试：%w", root.Name(), err)
	}
	return fmt.Errorf("无法写入 %s，请检查目录权限和磁盘空间后重试：%w", root.Name(), err)
}
