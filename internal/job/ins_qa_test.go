package job

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"rhythm-game-bvideo/internal/catalog"
	"rhythm-game-bvideo/internal/render"
	"rhythm-game-bvideo/internal/resource"
	"rhythm-game-bvideo/internal/score"
	"rhythm-game-bvideo/internal/tools"
	"strings"
	"testing"
)

// 输出目录必须是新建的，避免覆盖用户成片。
func TestQAINSExport(t *testing.T) {
	out := os.Getenv("QA_INS_OUT")
	if out == "" {
		t.Skip("指定 QA_INS_OUT 和修复前的 QA_OLD_HTML")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Mkdir(out, 0700))
	read := func(path string) []byte { b, e := os.ReadFile(path); must(e); return b }
	write := func(path string, b []byte) { must(os.WriteFile(path, b, 0600)) }
	root := t.TempDir()
	templates := filepath.Join(root, "templates")
	must(os.CopyFS(templates, os.DirFS("../../templates")))
	html := filepath.Join(templates, "text.html")
	old, current := read(os.Getenv("QA_OLD_HTML")), read(html)
	if bytes.Equal(old, current) {
		t.Fatal("模板相同")
	}
	dir := filepath.Join(root, "data")
	must(os.Mkdir(dir, 0700))
	fixture := filepath.Join(dir, "mini.json")
	write(fixture, bytes.ReplaceAll(read("../catalog/testdata/catalog-mini.json"), []byte(`"difficulty": "FTR"`), []byte(`"difficulty": "INS"`)))
	cata, e := catalog.Load(fixture, 1)
	must(e)
	qaPNG(t, filepath.Join(dir, "bg.png"), 960, 540, color.NRGBA{90, 120, 160, 255})
	qaPNG(t, filepath.Join(dir, "jackets", "256", "complete.jpg"), 256, 256, color.NRGBA{80, 40, 99, 255})
	bg := &resource.BgManifest{Songs: map[string]resource.SongBg{"complete": {Bg: "qa"}}, Bgs: map[string]resource.BgEntry{"qa": {Files: map[string]resource.BgFile{"960": {Path: "data/bg.png"}}}}}
	tt := tools.Detect(tools.Tools{}).Tools
	deps := Deps{Catalog: cata, Bg: bg, Tools: tt}
	ctx := context.Background()
	// 在色块内离文字和斜边较远处读取 8×8 像素。
	sample := func(path string) color.NRGBA {
		im, e := png.Decode(bytes.NewReader(read(path)))
		must(e)
		if im.Bounds().Size() != image.Pt(1920, 1080) {
			t.Fatal(im.Bounds())
		}
		var r, g, b, a int
		for y := 278; y < 286; y++ {
			for x := 1900; x < 1908; x++ {
				c := color.NRGBAModel.Convert(im.At(x, y)).(color.NRGBA)
				r += int(c.R)
				g += int(c.G)
				b += int(c.B)
				a += int(c.A)
			}
		}
		return color.NRGBA{uint8(r / 64), uint8(g / 64), uint8(b / 64), uint8(a / 64)}
	}
	target := color.NRGBA{36, 48, 120, 255}
	for _, format := range []string{"640x360", "480x360"} {
		t.Run(format, func(t *testing.T) {
			cache := filepath.Join(root, format)
			must(os.Mkdir(cache, 0700))
			src := filepath.Join(cache, "qa.mp4")
			qaRun(t, tt.FFmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size="+format+":rate=30", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2", "-c:v", "libx264", "-c:a", "aac", src)
			song := score.Song{Index: 1, SongID: "complete", Difficulty: score.DiffRef{Name: "INS"}, Score: score.ScoreRef{Achievement: 99}, Video: &score.VideoRef{LocalPath: src}, Clip: &score.ClipRange{DurationMs: 1500}}
			song.Clip.ConfirmedKey = score.ClipKey(song)
			cfg := Config{Project: &score.Project{SchemaVersion: 1, Game: "arcaea", Songs: []score.Song{song}}, Root: root, DataDir: dir, CacheDir: cache, WorkDir: filepath.Join(cache, "pipeline"), ClipsDir: filepath.Join(cache, "clips"), Output: filepath.Join(out, format+".mp4")}
			var hash string
			for i, tpl := range [][]byte{old, current, current} {
				write(html, tpl)
				result, e := NewJob(deps, cfg, nil).Run(ctx)
				if e != nil {
					t.Fatal(e)
				}
				if len(result.Segments) != 1 || result.Rendered != []int{1, 1, 0}[i] {
					t.Fatal(result)
				}
				segdir := filepath.Dir(result.Segments[0])
				fingerprint := string(read(filepath.Join(segdir, "input.json")))
				layer := filepath.Join(segdir, "text.png")
				t.Logf("轮次=%d 重新渲染=%d 指纹=%s 标签=%v", i+1, result.Rendered, fingerprint, sample(layer))
				if i == 0 && sample(layer) == target || i > 0 && sample(layer) != target || i > 0 && (hash == fingerprint) != (i == 2) {
					t.Error("缓存或颜色异常")
				}
				hash = fingerprint
				if i < 2 {
					path := filepath.Join(out, fmt.Sprintf("%s-%d.png", format, i))
					qaRun(t, tt.FFmpeg, "-v", "error", "-ss", "0.75", "-i", cfg.Output, "-frames:v", "1", path)
					c := sample(path)
					t.Logf("成片 %v", c)
					if i == 1 && (c.R < 31 || c.R > 41 || c.G < 43 || c.G > 53 || c.B < 115 || c.B > 125) {
						t.Errorf("色差超出每通道 5")
					}
				}
			}
			info, e := render.Probe(ctx, tt.FFprobe, cfg.Output)
			if e != nil || info.Width != 1920 || info.Height != 1080 || info.PixFmt != "yuv420p" || info.CodecName != "h264/aac" {
				t.Fatal(info, e)
			}
			t.Logf("成片 %+v", info)
		})
	}
	write(html, current)
	for code, want := range map[string]color.NRGBA{"PST": {10, 130, 190, 255}, "PRS": {100, 140, 60, 255}, "FTR": {80, 25, 75, 255}, "BYD": {130, 35, 40, 255}, "ETR": {93, 78, 118, 255}, "INS": target} {
		dest := filepath.Join(out, code+".png")
		must(render.RenderText(ctx, map[string]string{"diff": score.DiffName(code) + " 10.5", "diffClass": strings.ToLower(code)}, tt.Edge, html, filepath.Join(root, "profile"), dest))
		got := sample(dest)
		t.Log(code, got)
		if got != want {
			t.Errorf("%s 期望 %v", code, want)
		}
	}
}
