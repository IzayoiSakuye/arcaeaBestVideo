package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"rhythm-game-bvideo/internal/resource"
	"rhythm-game-bvideo/internal/score"
	"rhythm-game-bvideo/internal/store"
)

func qaState(n int) store.State {
	name := []string{"A", "B"}[n]
	song := score.Song{Index: 1, SongID: "complete", Difficulty: score.DiffRef{Name: "INS"}, Score: score.ScoreRef{Achievement: float64(99 - n), Pure: 980 + n, Far: 20 - n}, User: score.UserRef{Comment: "校对" + name}, Video: &score.VideoRef{URL: fmt.Sprintf("https://www.bilibili.com/video/BV1op4y1W7M2?p=%d", n+1)}, Clip: &score.ClipRange{StartMs: 1000 * n, DurationMs: 2000 + n*500}}
	song.Clip.ConfirmedKey = score.ClipKey(song)
	p := &score.Project{SchemaVersion: 1, Game: "arcaea", Source: score.Source{Type: "json"}, Player: score.Player{Name: name}, Songs: []score.Song{song}, PlayOrder: []score.PlayItem{},
		Thoughts: []score.Thought{{ID: name, Name: "感想" + name, DurationMs: 2000, Pages: []score.ThoughtPage{{Text: "正文" + name, Images: []score.ThoughtImage{{Path: name + ".png", Width: 123}}}}, Audio: score.ThoughtAudio{Kind: "custom", Path: name + ".wav", StartMs: 1000, EndMs: 3000}}}}
	if n == 1 {
		p.PlayOrder = []score.PlayItem{{Kind: "thought", ThoughtID: name}, {Kind: "song", SongIndex: 1}}
	}
	return store.State{Project: p, Notes: []string{"核对" + name}, AcknowledgedNotes: []int{0}}
}

func TestQAProjectRestart(t *testing.T) {
	if stage := os.Getenv("QA_PROJECT_STAGE"); stage != "" {
		qaProjectChild(t, stage)
		return
	}
	root := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(root, "分表 qa.exe")
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(name, data, 0700); err != nil {
		t.Fatal(err)
	}
	cwd := t.TempDir()
	for _, key := range []string{"APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"} {
		t.Setenv(key, cwd)
	}
	t.Setenv("QA_PROJECT_ROOT", root)
	// 每阶段核对独立随机回执和进程号，空跑或跳过均不能冒充完成。
	for _, stage := range []string{"create", "restore", "concurrent", "sameID", "permission"} {
		t.Run(stage, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			token := rand.Text()
			cmd := exec.CommandContext(ctx, name, "-test.run=^TestQAProjectRestart$", "-test.v", "-test.timeout=40s")
			cmd.Dir = cwd
			cmd.Env = append(os.Environ(), "QA_PROJECT_STAGE="+stage, "QA_PROJECT_NONCE="+token)
			out, err := cmd.CombinedOutput()
			t.Logf("%s", out)
			if err != nil {
				t.Fatal(stage, err)
			}
			proof := fmt.Sprintf("%s pid=%d nonce=%s", stage, cmd.Process.Pid, token)
			has := func(k string) bool { return bytes.Count(out, []byte(k+" "+proof)) == 1 }
			if !has("BEGIN") {
				t.Fatal("缺少子进程启动凭证")
			}
			if stage == "permission" && has("UNAVAILABLE") && bytes.Contains(out, []byte("--- SKIP: TestQAProjectRestart ")) {
				t.Skip("权限探针无法制造拒写，未验证权限恢复")
			}
			if !has("DONE") || !bytes.Contains(out, []byte("--- PASS: TestQAProjectRestart ")) || bytes.Contains(out, []byte("--- SKIP:")) {
				t.Fatal("子进程没有完整执行", stage)
			}
		})
	}
	if _, err = os.Stat(filepath.Join(cwd, "b50_data")); !os.IsNotExist(err) {
		t.Fatal("存档误写到工作目录")
	}
}

func qaProjectChild(t *testing.T, stage string) {
	root, err := store.ExecutableDir()
	if err != nil || root != os.Getenv("QA_PROJECT_ROOT") || filepath.Base(os.Args[0]) != "分表 qa.exe" {
		t.Fatal("子进程隔离目录或程序名不符", err)
	}
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	a := New()
	a.cacheRoot = t.TempDir()
	dir := filepath.Join(root, "b50_data")
	proof := fmt.Sprintf("%s pid=%d nonce=%s", stage, os.Getpid(), os.Getenv("QA_PROJECT_NONCE"))
	t.Log("BEGIN", proof, root)
	switch stage {
	case "create":
		list, e := a.ListProjectSaves()
		must(e)
		if len(list) != 0 {
			t.Fatal(list)
		}
		if _, e = a.Import("json", "", "{"); e == nil {
			t.Fatal("接受了错误输入")
		}
		state := qaState(0)
		b, e := json.Marshal(state.Project)
		must(e)
		d, e := a.Import("json", "", string(b))
		must(e)
		state.Project = d.Project
		x, e := a.CreateProjectSave(ProjectCursor{}, state)
		must(e)
		key := videoSourceKey("complete", "INS")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		a.videoTasks = map[string]*videoTask{key: {Cancel: cancel, State: VideoState{RequestID: "old"}}}
		a.videoQueue = []videoRequest{{Key: key, ID: "old"}}
		a.jobID = "busy"
		if _, e = a.CreateProjectSave(x.Cursor, qaState(1)); e == nil {
			t.Fatal("生成中允许切换")
		}
		a.jobID = ""
		y, e := a.CreateProjectSave(x.Cursor, qaState(1))
		must(e)
		if ctx.Err() == nil || len(a.videoQueue)+len(a.videoTasks) != 0 {
			t.Fatal("未取消旧任务")
		}
		z, e := a.OpenProjectSave(y.Cursor, x.Cursor.ID)
		must(e)
		a.videoTasks = map[string]*videoTask{key: {State: VideoState{RequestID: "new"}}}
		if a.failVideo(key, "old", errors.New("晚到")).Error != "" || a.videoTasks[key].State.Error != "" {
			t.Fatal("旧失败覆盖")
		}
		if _, e = a.UpdateProjectSave(x.Cursor, qaState(1)); e == nil {
			t.Fatal("接受旧会话")
		}
		if e = a.saveVideoSourceForSession(x.Cursor.Session, "complete", "INS", nil); e == nil {
			t.Fatal("旧来源写入")
		}
		time.Sleep(20 * time.Millisecond)
		cursor, e := a.UpdateProjectSave(z.Cursor, qaState(0))
		must(e)
		if cursor.Revision == z.Cursor.Revision {
			t.Fatal("未更新版本")
		}
		for _, kind := range []string{"clips", "pipeline", "thought"} {
			must(os.MkdirAll(filepath.Join(a.cacheRoot, kind), 0700))
		}
		a.videoTasks = nil
		must(a.ClearCache(true))
		for _, kind := range []string{"clips", "pipeline", "thought"} {
			if _, e = os.Stat(filepath.Join(a.cacheRoot, kind)); !os.IsNotExist(e) {
				t.Fatal("缓存未清", kind)
			}
		}
		must(os.WriteFile(filepath.Join(dir, "20000101_010101_001.json"), []byte("{"), 0600))
		must(os.WriteFile(filepath.Join(dir, "other.json"), []byte("{}"), 0600))
		t.Log("A→B→A，旧会话、旧任务、清缓存完成", x.Cursor.ID, y.Cursor.ID)
	case "restore":
		list, e := a.ListProjectSaves()
		must(e)
		t.Log(list)
		if len(list) != 3 || list[2].Error == "" || list[0].UpdatedAt <= list[1].UpdatedAt {
			t.Fatal("排序或损坏隔离失败")
		}
		var cur ProjectCursor
		for _, n := range []int{0, 1, 0} {
			v, e := a.OpenProjectSave(cur, list[n].ID)
			must(e)
			cur = v.Cursor
			song := v.State.Project.Songs[0]
			if !score.ClipConfirmed(song) {
				t.Fatal("已应用区间丢失")
			}
			if _, _, e := resource.VideoMaterial(context.Background(), "", a.cacheRoot, song); e == nil || !strings.Contains(e.Error(), "尚未就绪") {
				t.Fatal("错误放行缺失素材", e)
			} else {
				t.Log(e)
			}
			if !reflect.DeepEqual(v.State, qaState(n)) {
				b, _ := json.Marshal(v.State)
				t.Fatalf("恢复不符 %s", b)
			}
		}
		if _, e = a.OpenProjectSave(cur, list[2].ID); e == nil {
			t.Fatal("损坏档被打开")
		}
		other, e := store.Update(cur.ID, cur.Revision, qaState(1))
		must(e)
		if _, e = a.UpdateProjectSave(cur, qaState(0)); e == nil || !strings.Contains(e.Error(), "其他程序") {
			t.Fatal("未阻止冲突", e)
		}
		must(a.saveVideoSource("complete", "INS", &score.VideoRef{LocalPath: "global.mp4"}))
		copyState := qaState(0)
		copyState.Project.Songs[0].Video = &score.VideoRef{}
		dup, e := a.CreateProjectSave(cur, copyState)
		must(e)
		if !reflect.DeepEqual(dup.State, copyState) || dup.State.Project.Songs[0].Video.LocalPath != "" || dup.Cursor.ID == cur.ID {
			t.Fatal("副本被污染")
		}
		orig, e := store.Load(cur.ID)
		must(e)
		if orig.Revision != other.Revision {
			t.Fatal("覆盖外部更新")
		}
		blank := qaState(0)
		blank.Project.Songs[0].Video = nil
		seeded, e := a.CreateProjectSave(dup.Cursor, blank)
		must(e)
		if seeded.State.Project.Songs[0].Video.LocalPath != "global.mp4" {
			t.Fatal("未继承手动来源")
		}
		for _, bad := range []string{"blob:qa", "/preview/a", "data:qa"} {
			s := qaState(0)
			s.Project.Songs[0].Video.LocalPath = bad
			if _, e = store.Create(s); e == nil {
				t.Fatal("临时地址被保存")
			}
		}
		t.Log("完整状态逐字段相等，冲突、副本默认来源、临时地址通过")
	case "concurrent":
		const count = 32
		var wg sync.WaitGroup
		start := make(chan struct{})
		type created struct{ id, player string }
		ids := make(chan created, count)
		for i := range count {
			wg.Go(func() {
				s := qaState(0)
				s.Project.Player.Name = fmt.Sprint(i)
				<-start
				v, e := store.Create(s)
				if e != nil {
					t.Error(e)
					return
				}
				ids <- created{v.Summary.ID, fmt.Sprint(i)}
			})
		}
		close(start)
		wg.Wait()
		close(ids)
		suffix := 0
		players := map[string]bool{}
		re := regexp.MustCompile("^[0-9]{8}_[0-9]{6}_[0-9]{3}(_[1-9][0-9]*)?$")
		for result := range ids {
			id := result.id
			if !re.MatchString(id) {
				t.Error(id)
			}
			if strings.Count(id, "_") == 3 {
				suffix++
			}
			v, e := store.Load(id)
			must(e)
			if result.player != v.Summary.PlayerName || players[result.player] {
				t.Fatal("建档内容被覆盖", result, v.Summary)
			}
			players[result.player] = true
		}
		t.Logf("并发 %d，独立内容 %d，重名加序号 %d", count, len(players), suffix)
		if len(players) != count {
			t.Fatal("并发建档数量不足")
		}
	case "sameID":
		// 标准库虚拟时钟固定创建时间，真实文件系统负责排他发布和重名重试。
		synctest.Test(t, func(t *testing.T) {
			var files []store.Save
			for i := range 3 {
				state := qaState(0)
				state.Project.Player.Name = fmt.Sprint("固定时钟", i)
				v, e := store.Create(state)
				if e != nil {
					t.Fatal(e)
				}
				want := time.Now().Format("20060102_150405") + "_000"
				if i > 0 {
					want += fmt.Sprint("_", i)
				}
				if v.Summary.ID != want {
					t.Fatalf("得到 %s，期望 %s", v.Summary.ID, want)
				}
				files = append(files, v)
			}
			for _, v := range files {
				actual, e := store.Load(v.Summary.ID)
				if e != nil || actual.Revision != v.Revision || !reflect.DeepEqual(v.State, actual.State) {
					t.Fatal(v.Summary.ID, "同名覆盖", e)
				}
				t.Log("同名保留", actual.Summary.ID, actual.Summary.PlayerName)
			}
		})
	case "permission":
		v, e := a.CreateProjectSave(ProjectCursor{}, qaState(0))
		must(e)
		path := filepath.Join(dir, v.Cursor.ID+".json")
		before, e := os.ReadFile(path)
		must(e)
		// 只在测试目录用独立文件探测底层限制。特权用户可能绕过 chmod。
		if runtime.GOOS == "windows" {
			probe := filepath.Join(dir, "probe")
			next := probe + ".new"
			must(os.WriteFile(probe, []byte("a"), 0600))
			must(os.WriteFile(next, []byte("b"), 0600))
			must(os.Chmod(probe, 0400))
			e = os.Rename(next, probe)
			must(os.Chmod(probe, 0600))
		} else {
			must(os.Chmod(dir, 0500))
			var f *os.File
			f, e = os.CreateTemp(dir, "probe-")
			if e == nil {
				must(f.Close())
			}
			must(os.Chmod(dir, 0700))
		}
		if e == nil {
			t.Skip("UNAVAILABLE", proof)
		}
		if !errors.Is(e, os.ErrPermission) {
			t.Fatal("无法确认权限限制", e)
		}
		t.Log("独立探针拒写", e)
		subject, deny, allow := dir, os.FileMode(0500), os.FileMode(0700)
		if runtime.GOOS == "windows" {
			subject, deny, allow = path, 0400, 0600
		}
		must(os.Chmod(subject, deny))
		_, e = a.UpdateProjectSave(v.Cursor, qaState(1))
		must(os.Chmod(subject, allow))
		if !errors.Is(e, os.ErrPermission) || !strings.Contains(e.Error(), dir) {
			t.Fatal("未报告真实权限失败及路径", e)
		}
		t.Log("实际更新拒写", e)
		after, e := os.ReadFile(path)
		must(e)
		if !bytes.Equal(before, after) {
			t.Fatal("失败后原始字节改变")
		}
		parts, e := filepath.Glob(filepath.Join(dir, "*.part"))
		must(e)
		if len(parts) != 0 {
			t.Fatal("临时文件残留", parts)
		}
		cur, e := a.UpdateProjectSave(v.Cursor, qaState(1))
		must(e)
		saved, e := store.Load(v.Cursor.ID)
		must(e)
		if saved.Revision != cur.Revision || cur.Revision == v.Cursor.Revision || !reflect.DeepEqual(saved.State, qaState(1)) {
			t.Fatal("重试后内容不符")
		}
		t.Logf("原档和失败后 SHA256 均为 %x，重试后 %s", sha256.Sum256(before), cur.Revision)
	default:
		t.Fatal("未知阶段", stage)
	}
	if !t.Failed() {
		t.Log("DONE", proof)
	}
}
