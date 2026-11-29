package workerapi

import (
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ieyoukan/3d-scanner/server/internal/httpapi"
	"github.com/ieyoukan/3d-scanner/server/internal/jobs"
	"github.com/ieyoukan/3d-scanner/server/internal/reconstruction"
	"github.com/ieyoukan/3d-scanner/server/internal/store"
	"github.com/ieyoukan/3d-scanner/server/internal/vps"
	"github.com/ieyoukan/3d-scanner/server/internal/workspace"
)

const scanID = "00000000-0000-4000-8000-000000000001"

type fakeJobs struct {
	notified int
	splatErr error
	removed  string
}

func (f *fakeJobs) Notify()                                    { f.notified++ }
func (f *fakeJobs) EnqueueSplat(context.Context, string) error { return f.splatErr }
func (f *fakeJobs) Remove(_ context.Context, id string) (jobs.Removal, error) {
	if id != scanID {
		return "", store.ErrNotFound
	}
	f.removed = id
	return jobs.RemovalCancelled, nil
}

type fakeLocalizer struct {
	gotPath  string
	gotNear  *vps.Near
	gotQuery vps.Query
	err      error
}

func (f *fakeLocalizer) Localize(_ context.Context, m *workspace.Scan, q vps.Query) (vps.Result, error) {
	f.gotPath = q.Path
	f.gotNear = q.Near
	f.gotQuery = q
	if f.err != nil {
		return vps.Result{}, f.err
	}
	return vps.Result{Localized: true, Position: [3]float64{1, 2, 3}, Forward: [3]float64{0, 0, 1}, Down: [3]float64{0, 1, 0},
		Camera: &reconstruction.Intrinsics{Width: 720, Height: 1600, Fx: 1200, Fy: 1200, Cx: 360, Cy: 800}, Matches: 42, MapImages: 9,
		Engine: vps.EngineResident}, nil
}

// pair は、同じ PVC を共有する API（クライアント）とワーカー（サーバー）を作る。
func pair(t *testing.T) (*Client, *fakeJobs, *fakeLocalizer, *workspace.Root) {
	t.Helper()
	root, err := workspace.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	fj, fl := &fakeJobs{}, &fakeLocalizer{}
	info := httpapi.PipelineInfo{MeshMode: "openmvs", SplatDevice: "cpu"}
	srv := httptest.NewServer(NewServer(fj, fl, root, info, nil, nil).Handler())
	t.Cleanup(srv.Close)
	return NewClient(srv.URL, root, httpapi.PipelineInfo{MeshMode: "unknown"}, nil), fj, fl, root
}

func TestClientServerRoundTrip(t *testing.T) {
	c, fj, fl, root := pair(t)
	ctx := context.Background()

	if res, err := c.Remove(ctx, scanID); err != nil || res != jobs.RemovalCancelled || fj.removed != scanID {
		t.Errorf("Remove = %q, %v", res, err)
	}
	if _, err := c.Remove(ctx, "00000000-0000-4000-8000-000000000009"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("無いスキャンの削除 = %v, want ErrNotFound", err)
	}

	fj.splatErr = store.ErrConflict
	if err := c.EnqueueSplat(ctx, scanID); !errors.Is(err, store.ErrConflict) {
		t.Errorf("EnqueueSplat = %v, want ErrConflict", err)
	}

	// 位置合わせ: 写真は共有の一時ディレクトリに置き、相対パスで渡す。
	tmp, _ := root.NewTemp("query-")
	photo := filepath.Join(tmp, "frame_0001.jpg")
	os.WriteFile(photo, []byte("jpeg"), 0o640)
	ws, _ := root.Scan(scanID)
	out, err := c.Localize(ctx, ws, vps.Query{Path: photo, Width: 10, Height: 20})
	if err != nil || !out.Localized || out.Matches != 42 || out.Position != [3]float64{1, 2, 3} || out.Down != [3]float64{0, 1, 0} {
		t.Errorf("Localize = %+v, %v", out, err)
	}
	if out.Camera == nil || out.Camera.Fx != 1200 || out.Camera.Height != 1600 {
		t.Errorf("画角が伝わっていない: %+v", out.Camera)
	}
	if fl.gotPath != photo || fl.gotNear != nil {
		t.Errorf("ワーカーが受け取ったパス = %q（手がかり %+v）, want %q", fl.gotPath, fl.gotNear, photo)
	}
	// 手がかりもワーカーに伝わる。
	os.WriteFile(photo, []byte("jpeg"), 0o640)
	near := &vps.Near{Position: [3]float64{1, 2, 3}, Forward: [3]float64{0, 0, -1}}
	if _, err := c.Localize(ctx, ws, vps.Query{Path: photo, Width: 10, Height: 20, Near: near}); err != nil {
		t.Errorf("Localize（手がかり付き）= %v", err)
	}
	if fl.gotNear == nil || *fl.gotNear != *near {
		t.Errorf("ワーカーが受け取った手がかり = %+v, want %+v", fl.gotNear, near)
	}
	// 画角と方式もワーカーに伝わり、使った方式が返る。
	cam := &reconstruction.Intrinsics{Width: 10, Height: 20, Fx: 9, Fy: 9, Cx: 5, Cy: 10}
	out, err = c.Localize(ctx, ws, vps.Query{Path: photo, Width: 10, Height: 20, Camera: cam, Engine: vps.EngineCLI})
	if err != nil || out.Engine != vps.EngineResident || fl.gotQuery.Engine != vps.EngineCLI || fl.gotQuery.Camera == nil || *fl.gotQuery.Camera != *cam {
		t.Errorf("Localize（画角・方式）= %+v, %v / ワーカーが受け取ったもの %+v", out, err, fl.gotQuery)
	}
	fl.err = vps.ErrBusy
	if _, err := c.Localize(ctx, ws, vps.Query{Path: photo}); !errors.Is(err, vps.ErrBusy) {
		t.Errorf("Localize（処理中）= %v, want ErrBusy", err)
	}
	// 一時ディレクトリの外の写真は、送る前に断る。
	if _, err := c.Localize(ctx, ws, vps.Query{Path: "/etc/passwd"}); err == nil {
		t.Error("一時ディレクトリの外のパスを送った")
	}

	if got := c.PipelineInfo(ctx); got.MeshMode != "openmvs" {
		t.Errorf("PipelineInfo = %+v", got)
	}
}

func TestServerRejectsPathOutsideTemp(t *testing.T) {
	root, _ := workspace.New(t.TempDir())
	srv := httptest.NewServer(NewServer(&fakeJobs{}, &fakeLocalizer{}, root, httpapi.PipelineInfo{}, nil, nil).Handler())
	defer srv.Close()
	c := NewClient(srv.URL, root, httpapi.PipelineInfo{}, nil)
	var out localizeResult
	for _, p := range []string{"../scans/x/images/frame_0001.jpg", "/etc/passwd", ""} {
		err := c.do(context.Background(), "POST", "/internal/scans/"+scanID+"/localize", localizeRequest{Path: p}, &out)
		if err == nil {
			t.Errorf("パス %q を受け付けた", p)
		}
	}
}

func TestClientWorkerDown(t *testing.T) {
	root, _ := workspace.New(t.TempDir())
	// 誰も待ち受けていない宛先。
	c := NewClient("http://127.0.0.1:1", root, httpapi.PipelineInfo{MeshMode: "fallback"}, nil)
	if _, err := c.Remove(context.Background(), scanID); !errors.Is(err, httpapi.ErrWorkerUnavailable) {
		t.Errorf("Remove = %v, want ErrWorkerUnavailable", err)
	}
	if got := c.PipelineInfo(context.Background()); got.MeshMode != "fallback" {
		t.Errorf("届かないときは設定から分かる値を返すはず: %+v", got)
	}
}

type fakeLive struct{ ids chan string }

func (f fakeLive) NotifyLive(id string) { f.ids <- id }

func TestNotifyLive(t *testing.T) {
	root, err := workspace.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(&fakeJobs{}, &fakeLocalizer{}, root, httpapi.PipelineInfo{}, nil, nil)
	f := fakeLive{ids: make(chan string, 1)}
	srv.SetLive(f)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	c := NewClient(ts.URL, root, httpapi.PipelineInfo{}, nil)
	c.NotifyLive(scanID)
	select {
	case id := <-f.ids:
		if id != scanID {
			t.Fatalf("知らせた ID = %q", id)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ワーカーに知らせが届かない")
	}
	// UUID でない ID は断る（作業場所の外を指させない）。
	if err := c.do(context.Background(), "POST", "/internal/live/..%2Fx/notify", nil, nil); err == nil {
		t.Fatal("UUID でない ID を受け付けた")
	}
}
