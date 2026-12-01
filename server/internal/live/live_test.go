package live

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/ieyoukan/3d-scanner/server/internal/scan"
	"github.com/ieyoukan/3d-scanner/server/internal/workspace"
)

// TestHelperLivemap は偽の livemap.py。届いた写真の枚数を数え、版を 1 つ進めて答える。LIVEMAP_FAKE=fail なら失敗する。
func TestHelperLivemap(t *testing.T) {
	mode := os.Getenv("LIVEMAP_FAKE")
	if mode == "" {
		return
	}
	fmt.Println(`{"ready": true, "pycolmap": "fake"}`)
	sc := bufio.NewScanner(os.Stdin)
	version := 0
	for sc.Scan() {
		var req struct {
			ID  int64  `json:"id"`
			Dir string `json:"dir"`
		}
		json.Unmarshal(sc.Bytes(), &req)
		if mode == "fail" {
			fmt.Printf("{\"id\": %d, \"ok\": false, \"error\": \"RuntimeError: だめ\"}\n", req.ID)
			continue
		}
		entries, _ := os.ReadDir(filepath.Join(req.Dir, "images"))
		version++
		fmt.Printf("{\"id\": %d, \"ok\": true, \"images\": %d, \"registered\": %d, \"points\": %d, \"version\": %d}\n",
			req.ID, len(entries), len(entries), 100*len(entries), version)
	}
	os.Exit(0)
}

func newManager(t *testing.T, mode string) (*Manager, *workspace.Root) {
	t.Helper()
	root, err := workspace.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	m := New(root, "unused", 0, 1600, nil)
	m.proc.Env = append(m.proc.Env, "LIVEMAP_FAKE="+mode)
	m.proc.Command = func() *exec.Cmd { return exec.Command(os.Args[0], "-test.run=^TestHelperLivemap$") }
	return m, root
}

func newLive(t *testing.T, root *workspace.Root, images int) *workspace.Live {
	t.Helper()
	id, _ := scan.NewID()
	l, _ := root.Live(id)
	if err := l.Create(); err != nil {
		t.Fatal(err)
	}
	addImages(l, images)
	return l
}

func addImages(l *workspace.Live, n int) {
	have := l.NumImages()
	for i := 1; i <= n; i++ {
		os.WriteFile(filepath.Join(l.ImagesDir(), fmt.Sprintf("frame_%04d.jpg", have+i)), []byte("jpeg"), 0o640)
	}
}

func waitStatus(t *testing.T, l *workspace.Live, ok func(Status) bool) Status {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if st := ReadStatus(l); ok(st) {
			return st
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("状態が変わらない: %+v", ReadStatus(l))
	return Status{}
}

func TestManagerGrowsTheMap(t *testing.T) {
	m, root := newManager(t, "ok")
	// 係を動かす前に写真が届いていても（前のプロセスが育てきれずに止まった等）、起動時に拾い直して 1 回だけ育てる。
	// （知らせも送ると、起動時の拾い直しと重なって 2 回育つことがあり、版が 2 になる。それでも動きとしては正しいが、
	// テストの結果が揺れるので、ここでは知らせを送らない。）
	l := newLive(t, root, 3)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go m.Run(ctx)
	st := waitStatus(t, l, func(s Status) bool { return s.Processed == 3 && !s.Working })
	if st.Registered != 3 || st.Points != 300 || st.Version != 1 || st.Images != 3 || st.Error != "" {
		t.Fatalf("1 回目 = %+v", st)
	}

	// 知らせが届かなくても、拾い直しで足す。
	addImages(l, 2)
	m.sweep()
	st = waitStatus(t, l, func(s Status) bool { return s.Processed == 5 && !s.Working })
	if st.Version != 2 || st.Registered != 5 {
		t.Fatalf("2 回目 = %+v", st)
	}
}

func TestManagerReportsFailure(t *testing.T) {
	m, root := newManager(t, "fail")
	l := newLive(t, root, 2)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go m.Run(ctx)
	m.Notify(l.ID())
	st := waitStatus(t, l, func(s Status) bool { return s.Error != "" && !s.Working })
	if st.Processed != 0 || st.Images != 2 {
		t.Fatalf("失敗したとき = %+v", st)
	}
}

func TestCleanIdle(t *testing.T) {
	m, root := newManager(t, "ok")
	old := newLive(t, root, 1)
	fresh := newLive(t, root, 1)
	long := time.Now().Add(-2 * idleAfter)
	for _, p := range []string{old.Dir(), old.ImagesDir(), old.StatusPath()} {
		os.Chtimes(p, long, long)
	}
	m.cleanIdle()
	if old.Exists() || !fresh.Exists() {
		t.Fatalf("古い作業場所 %v / 新しい作業場所 %v", old.Exists(), fresh.Exists())
	}
}

// TestLivemapWithRealPycolmap は本物の livemap.py を動かす（pycolmap の入った Python と写真があるときだけ）。
//
//	LIVEMAP_TEST_PYTHON=/path/to/python LIVEMAP_TEST_IMAGES=/path/to/frames go test ./internal/live -run Real
//
// LIVEMAP_TEST_IMAGES には、同じ場所を順に撮った写真（frame_0001.jpg ...）を 8 枚以上置く。
func TestLivemapWithRealPycolmap(t *testing.T) {
	python, src := os.Getenv("LIVEMAP_TEST_PYTHON"), os.Getenv("LIVEMAP_TEST_IMAGES")
	if python == "" || src == "" {
		t.Skip("LIVEMAP_TEST_PYTHON と LIVEMAP_TEST_IMAGES があるときだけ動かす")
	}
	root, err := workspace.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	m := New(root, python, 4, 1600, nil)
	defer m.proc.Close()
	l := newLive(t, root, 0)
	names, _ := filepath.Glob(filepath.Join(src, "*.jpg"))
	if len(names) < 8 {
		t.Skip("写真が 8 枚より少ない")
	}
	for round, batch := range [][]string{names[:4], names[4:8]} {
		for _, n := range batch {
			b, _ := os.ReadFile(n)
			os.WriteFile(filepath.Join(l.ImagesDir(), filepath.Base(n)), b, 0o640)
		}
		m.update(context.Background(), l.ID())
		st := ReadStatus(l)
		t.Logf("%d 回目: %+v", round+1, st)
		if st.Error != "" || st.Version != round+1 || st.Registered < 2 || st.Points == 0 {
			t.Fatalf("%d 回目の状態 = %+v", round+1, st)
		}
	}
	b, err := os.ReadFile(l.PointsPath())
	if err != nil || len(b) < 28 || string(b[:4]) != "LIVE" {
		t.Fatalf("points.bin = %d バイト, %v", len(b), err)
	}
}

func TestLiveImageSize(t *testing.T) {
	for _, c := range []struct{ configured, want int }{
		{0, maxImageSize},
		{1600, maxImageSize},
		{800, 800},
	} {
		if got := liveImageSize(c.configured); got != c.want {
			t.Errorf("liveImageSize(%d) = %d, want %d", c.configured, got, c.want)
		}
	}
}
