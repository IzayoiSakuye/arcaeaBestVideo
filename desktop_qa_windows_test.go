//go:build windows && production && desktop

package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	wr "github.com/wailsapp/wails/v2/pkg/runtime"
	"rhythm-game-bvideo/internal/app"
	"rhythm-game-bvideo/internal/store"
)

func TestQADesktopSave(t *testing.T) {
	root := t.TempDir()
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	b, e := os.ReadFile(exe)
	if e != nil {
		t.Fatal(e)
	}
	child := filepath.Join(root, "qa-window.exe")
	if e = os.WriteFile(child, b, 0700); e != nil {
		t.Fatal(e)
	}
	if e = os.CopyFS(filepath.Join(root, "templates"), os.DirFS("templates")); e != nil {
		t.Fatal(e)
	}
	data := filepath.Join(root, "data")
	if e = os.Mkdir(data, 0700); e != nil {
		t.Fatal(e)
	}
	mini, e := os.ReadFile("internal/catalog/testdata/catalog-mini.json")
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(data, "arcaea-catalog.json"), mini, 0600); e != nil {
		t.Fatal(e)
	}
	profile := t.TempDir()
	for _, key := range []string{"LOCALAPPDATA", "APPDATA", "USERPROFILE", "TEMP", "TMP", "WEBVIEW2_USER_DATA_FOLDER"} {
		t.Setenv(key, profile)
	}
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("NO_PROXY", "localhost,127.0.0.1")
	for _, stage := range []string{"edit", "restart"} {
		ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
		cmd := exec.CommandContext(ctx, child, "-test.v", "-test.run=^TestQAWindowChild$", "-test.timeout=30s")
		cmd.Dir = profile
		cmd.Env = append(os.Environ(), "QA_WINDOW="+stage, "QA_DIR="+root)
		out, e := cmd.CombinedOutput()
		cancel()
		t.Logf("%s %s", stage, out)
		if e != nil {
			t.Fatal(e)
		}
		files, _ := filepath.Glob(filepath.Join(root, "b50_data", "*.json"))
		if len(files) != 2 {
			t.Fatal(files)
		}
		seen := map[string]bool{}
		for _, path := range files {
			doc, e := os.ReadFile(path)
			if e != nil {
				t.Fatal(e)
			}
			var save struct{ State store.State }
			if e = json.Unmarshal(doc, &save); e != nil {
				t.Fatal(e)
			}
			p := save.State.Project
			name := p.Player.Name
			seen[name] = true
			song := p.Songs[0]
			if name == "A" && (song.User.Comment != "关窗前最后一次编辑" || song.Score.Achievement != 99 || song.Clip.StartMs != 0 || p.PlayOrder == nil || len(p.PlayOrder) != 0) ||
				name == "B" && (song.User.Comment != "初始B" || song.Score.Achievement != 98 || song.Clip.StartMs != 1000 || len(p.PlayOrder) != 2 || p.PlayOrder[0].ThoughtID != "B") {
				t.Fatal(string(doc))
			}
			if song.Video.LocalPath != name+".mp4" || p.Thoughts[0].Pages[0].Images[0].Path != name+".png" || p.Thoughts[0].Audio.Path != name+".wav" {
				t.Fatal(string(doc))
			}
			t.Log("重读磁盘校验通过", filepath.Base(path), name, song.Score.Achievement, song.User.Comment, song.Video.LocalPath, song.Clip.StartMs, p.PlayOrder)
		}
		if !seen["A"] || !seen["B"] {
			t.Fatal(seen)
		}
	}
}

func TestQAWindowChild(t *testing.T) {
	exe, _ := os.Executable()
	if filepath.Base(exe) != "qa-window.exe" || filepath.Dir(exe) != os.Getenv("QA_DIR") {
		t.Skip("只运行隔离子进程")
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// Go 测试协程与 Wails 主线程不同，须在当前线程初始化 COM。
	ole := syscall.NewLazyDLL("ole32.dll")
	if hr, _, _ := ole.NewProc("CoInitializeEx").Call(0, 2); hr > 1 {
		t.Fatalf("COM %#x", hr)
	}
	defer ole.NewProc("CoUninitialize").Call()
	a := app.New()
	var calls, blocks, ok atomic.Int32
	t.Logf("PID=%d", os.Getpid())
	e := wails.Run(&options.App{
		Title: "ARCB-21 QA", Width: 1280, Height: 850, StartHidden: true,
		Windows:     &windows.Options{WebviewUserDataPath: os.Getenv("APPDATA")},
		AssetServer: &assetserver.Options{Assets: assets, Handler: app.NewPreviewHandler(a)},
		OnStartup:   a.Startup, Bind: []interface{}{a},
		OnBeforeClose: func(ctx context.Context) bool {
			calls.Add(1)
			blocked := a.BeforeClose(ctx)
			if blocked {
				blocks.Add(1)
			}
			t.Log("关窗拦截", blocked)
			return blocked
		},
		OnDomReady: func(ctx context.Context) {
			wr.EventsOn(ctx, "qa:done", func(args ...interface{}) {
				t.Log("WebView2", args)
				if len(args) > 0 && args[0] == "ok" {
					ok.Add(1)
				}
				wr.Quit(ctx)
			})
			stage, _ := json.Marshal(os.Getenv("QA_WINDOW"))
			wr.WindowExecJS(ctx, "("+desktopFlow+")("+string(stage)+")")
		},
	})
	if e != nil {
		t.Fatal(e)
	}
	if calls.Load() != 2 || blocks.Load() != 1 || ok.Load() != 1 {
		t.Fatal("窗口未完成一次拦截和一次放行", calls.Load(), blocks.Load(), ok.Load())
	}
}

const desktopFlow = `async stage=>{
 const delay=ms=>new Promise(r=>setTimeout(r,ms));
 const wait=async get=>{for(let i=0;i<100;i++){if(get())return get();await delay(40)}throw Error(String(get))};
 const q=s=>document.querySelector(s);
 const click=async label=>{
 const b=await wait(()=>[...document.querySelectorAll('button')].find(b=>!b.disabled&&(b.querySelector('.nav-label')?.textContent||b.textContent).trim()===label));
 b.click();await delay(100);
 };
 const fill=value=>{
 const el=q('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,value);
 el.dispatchEvent(new Event('input',{bubbles:true}));
 };
 try{
 await wait(()=>q('.nav-item'));await delay(500);await click('导入图片 / JSON');
 await wait(()=>q('.save-picker'));
 const home=()=>click('导入图片 / JSON');
 const check=async (name,comment)=>{
   await wait(()=>q('.thought-editor')&&q('textarea')?.value==='感想'+name);
   await click('识别信息');
   await wait(()=>q('textarea')?.value===comment);
   await wait(()=>q('input[max="10000000"]')?.value===(name==='A'?'9900000':'9800000'));
 };
 const open=async (name,comment)=>{
   const picker=await wait(()=>q('.save-picker')?.options.length===3&&q('.save-picker'));
   picker.value=[...picker.options].find(o=>o.textContent.includes(name+' ·')).value;
   picker.dispatchEvent(new Event('change',{bubbles:true}));
   await check(name,comment);
 };
 if(stage==='edit'){
   for(const name of ['A','B']){
     await click('JSON 导入');
     const project={schema_version:1,game:'arcaea',player:{name},source:{type:'json'},
       thoughts:[{id:name,name,pages:[{text:'感想'+name,images:[{path:name+'.png',x:0,y:0,width:150}]}],
         duration_ms:2000,audio:{kind:'custom',path:name+'.wav',start_ms:0,end_ms:2000}}],
       play_order:name==='A'?[]:[{kind:'thought',thought_id:name},{kind:'song',song_index:1}],
       songs:[{index:1,song_id:'complete',difficulty:{name:'FTR',constant:10.5},
         score:{achievement:name==='A'?99:98,pure:990,far:10,lost:0},user:{comment:'初始'+name},
         video:{local_path:name+'.mp4'},clip:{start_ms:name==='A'?0:1000,duration_ms:2000}}]};
     fill(JSON.stringify(project));await click('导入');await check(name,'初始'+name);await home();
   }
   await open('A','初始A');
 }else{
   if(q('.save-status'))throw Error('不应自动打开');
   await open('A','关窗前最后一次编辑');await home();await open('B','初始B');
   await home();await open('A','关窗前最后一次编辑');
 }
 if(stage==='edit')fill('关窗前最后一次编辑');
 await delay(0);
 window.runtime.EventsEmit('qa:done','ok',q('.save-status').textContent,q('textarea').value);
 }catch(e){window.runtime.EventsEmit('qa:done',String(e),document.body.innerText.slice(0,900))}
}`
