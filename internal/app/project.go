package app

import (
	"context"
	"crypto/rand"
	"errors"
	"sync"

	"rhythm-game-bvideo/internal/score"
	"rhythm-game-bvideo/internal/store"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// 每次打开都换会话，避免 A → B → A 后旧请求仍能使用相同的磁盘版本。
type ProjectCursor struct {
	ID       string `json:"id"`
	Session  string `json:"session"`
	Revision string `json:"revision"`
}

type ProjectSave struct {
	Cursor  ProjectCursor `json:"cursor"`
	Summary store.Summary `json:"summary"`
	State   store.State   `json:"state"`
}

func (a *App) ListProjectSaves() ([]store.Summary, error) {
	return store.List()
}

func (a *App) OpenProjectSave(current ProjectCursor, id string) (ProjectSave, error) {
	return a.switchProject(current, func() (store.Save, error) {
		return store.Load(id)
	})
}

func (a *App) CreateProjectSave(current ProjectCursor, state store.State) (ProjectSave, error) {
	return a.switchProject(current, func() (store.Save, error) {
		if p := state.Project; p != nil && p.Source.Type != "manual" {
			// 识别结果可能需要用定数反查难度。曲库缺失时仍可保存原始输入。
			songs := p.Songs
			if p.Source.Type == score.KindImage {
				if resolved, err := a.resolveProject(p); err == nil {
					songs = resolved.Project.Songs
				}
			}
			if err := seedVideoSources(p, songs); err != nil {
				return store.Save{}, err
			}
		}
		return store.Create(state)
	})
}

func (a *App) switchProject(current ProjectCursor, load func() (store.Save, error)) (ProjectSave, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := a.checkCursorLocked(current); err != nil {
		return ProjectSave{}, err
	}
	if a.jobID != "" || a.thoughtBusy {
		return ProjectSave{}, errors.New("生成或感想预览进行中，请结束后再切换存档")
	}
	save, err := load()
	if err != nil {
		return ProjectSave{}, err
	}
	// 读取或创建成功后才撤销旧任务。录像文件仍由各档共享。
	for _, task := range a.videoTasks {
		if task.Cancel != nil {
			task.Cancel()
		}
	}
	a.videoTasks = nil
	a.videoQueue = nil
	a.remotePreviews = nil
	a.project = ProjectCursor{ID: save.Summary.ID, Session: rand.Text(), Revision: save.Revision}
	return ProjectSave{Cursor: a.project, Summary: save.Summary, State: save.State}, nil
}

func (a *App) UpdateProjectSave(current ProjectCursor, state store.State) (ProjectCursor, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := a.checkCursorLocked(current); err != nil {
		return ProjectCursor{}, err
	}
	if current.ID == "" {
		return ProjectCursor{}, errors.New("请先创建或打开存档")
	}
	save, err := store.Update(current.ID, current.Revision, state)
	if err != nil {
		return ProjectCursor{}, err
	}
	a.project.Revision = save.Revision
	return a.project, nil
}

func (a *App) checkCursorLocked(current ProjectCursor) error {
	if a.project != current || a.closeGuard.approved {
		return errors.New("当前存档或版本已改变，操作已取消")
	}
	return nil
}

func (a *App) projectSession() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.project.Session
}

// 关窗回调不能等待前端或磁盘，否则主线程可能无法投递保存事件。
type projectCloseGuard struct {
	mu       sync.Mutex
	enabled  bool
	request  string
	approved bool
}

func (a *App) EnableProjectCloseGuard() {
	g := &a.closeGuard
	g.mu.Lock()
	defer g.mu.Unlock()
	g.enabled = true
}

func (a *App) BeforeClose(ctx context.Context) bool {
	g := &a.closeGuard
	g.mu.Lock()
	if !g.enabled || g.approved {
		g.mu.Unlock()
		return false
	}
	if g.request != "" {
		g.mu.Unlock()
		return true
	}
	g.request = rand.Text()
	request := g.request
	g.mu.Unlock()
	go runtime.EventsEmit(ctx, "project:before-close", request)
	return true
}

func (a *App) ResolveProjectClose(request string, current ProjectCursor, allow bool) error {
	if err := a.resolveClose(request, current, allow); err != nil {
		return err
	}
	if allow {
		runtime.Quit(a.context())
	}
	return nil
}

func (a *App) resolveClose(request string, current ProjectCursor, allow bool) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	g := &a.closeGuard
	g.mu.Lock()
	defer g.mu.Unlock()
	if request == "" || request != g.request {
		return errors.New("关窗请求已失效")
	}
	g.request = ""
	if allow && current != a.project {
		return errors.New("存档已改变，请确认编辑已保存后重试关闭")
	}
	g.approved = allow
	return nil
}
