package vps

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/ieyoukan/3d-scanner/server/internal/reconstruction"
)

// TestHelperVpsd は偽の vpsd.py（テストの中から別プロセスとして起動する）。VPSD_FAKE で振る舞いを決める:
//
//	ok     依頼ごとに答える（手がかりがあれば比べた枚数 6、画角が来ればそのまま返す）
//	die    起動してすぐ止まる（pycolmap が無いとき）
//	hang   依頼を受けても答えない
//	crash  依頼を受けたら止まる
func TestHelperVpsd(t *testing.T) {
	mode := os.Getenv("VPSD_FAKE")
	if mode == "" {
		return
	}
	if mode == "die" {
		fmt.Fprintln(os.Stderr, "ModuleNotFoundError: No module named 'pycolmap'")
		os.Exit(1)
	}
	fmt.Println(`{"ready": true, "pycolmap": "fake"}`)
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct {
			ID int64 `json:"id"`
			residentRequest
		}
		json.Unmarshal(sc.Bytes(), &req)
		switch mode {
		case "hang":
			time.Sleep(time.Hour)
		case "crash":
			os.Exit(3)
		}
		res := residentResponse{ID: req.ID, OK: true, Localized: true, Position: [3]float64{1, 2, 3},
			Forward: [3]float64{0, 0, 1}, Down: [3]float64{0, 1, 0}, Camera: req.Camera, Matches: 99,
			ComparedImages: req.MaxImages, MapImages: 66}
		if req.Near != nil {
			res.ComparedImages = req.NearImages
		}
		fmt.Println(`{"id": -1, "ok": true}`) // 関係ない答えは読み飛ばされる
		b, _ := json.Marshal(res)
		fmt.Println(string(b))
	}
	os.Exit(0)
}

// TestResidentRequestJSON: vpsd.py は小文字の項目名で読む（Go の既定の大文字の名前だと KeyError になった）。
func TestResidentRequestJSON(t *testing.T) {
	b, _ := json.Marshal(residentRequest{Camera: &reconstruction.Intrinsics{Width: 720, Height: 1600, Fx: 1089, Fy: 1089, Cx: 360, Cy: 800},
		Near: &residentNear{Position: [3]float64{1, 2, 3}}})
	for _, want := range []string{`"camera":{"width":720,"height":1600,"fx":1089,"fy":1089,"cx":360,"cy":800}`, `"near":{"position":[1,2,3]`, `"maxImageSize"`} {
		if !strings.Contains(string(b), want) {
			t.Errorf("依頼の JSON に %s が無い: %s", want, b)
		}
	}
}

func fakeResident(mode string) *Resident {
	r := NewResident("unused", 2, nil)
	r.p.Env = append(r.p.Env, "VPSD_FAKE="+mode)
	r.p.Command = func() *exec.Cmd { return exec.Command(os.Args[0], "-test.run=^TestHelperVpsd$") }
	return r
}

func TestLocalizeResidentFirst(t *testing.T) {
	root, ws, q := newMap(t)
	run := &fakeColmap{registered: true}
	l := newLocalizer(run, root)
	l.Resident = fakeResident("ok")
	defer l.Resident.Close()

	res, err := l.Localize(context.Background(), ws, q)
	if err != nil || res.Engine != EngineResident || res.Position != [3]float64{1, 2, 3} || res.ComparedImages != 60 || res.MapImages != 66 {
		t.Fatalf("Localize = %+v, %v", res, err)
	}
	if len(run.calls) != 0 {
		t.Fatalf("常駐版で答えたのに COLMAP の CLI を動かした: %v", run.calls)
	}
	// 手がかりと画角は常駐版に渡る。プロセスは続けて使う。
	q.Near = &Near{Position: [3]float64{1, 0, 0}, Forward: [3]float64{0, 0, 1}}
	q.Camera = nil
	if res, err := l.Localize(context.Background(), ws, q); err != nil || res.ComparedImages != 6 {
		t.Fatalf("手がかり付き = %+v, %v", res, err)
	}
	// 方式を cli と指定すれば CLI で位置合わせする（比べるため）。
	q.Engine = EngineCLI
	if res, err := l.Localize(context.Background(), ws, q); err != nil || res.Engine != EngineCLI || len(run.calls) == 0 {
		t.Fatalf("cli を指定 = %+v, %v（COLMAP の呼び出し %d 回）", res, err, len(run.calls))
	}
}

func TestLocalizeFallsBackToCLIWhenResidentCannotStart(t *testing.T) {
	root, ws, q := newMap(t)
	run := &fakeColmap{registered: true}
	l := newLocalizer(run, root)
	l.Resident = fakeResident("die")
	res, err := l.Localize(context.Background(), ws, q)
	if err != nil || res.Engine != EngineCLI || !res.Localized {
		t.Fatalf("起動できないとき = %+v, %v", res, err)
	}
	// 起動に失敗したら、しばらくは試さずに CLI を使う（毎回起動を待たない）。
	os.WriteFile(q.Path, []byte("jpeg"), 0o640)
	start := time.Now()
	if res, _ := l.Localize(context.Background(), ws, q); res.Engine != EngineCLI || time.Since(start) > 5*time.Second {
		t.Fatalf("2 回目 = %+v（%v）", res, time.Since(start))
	}
	// 常駐版だけと決めているなら、CLI に戻さずエラーにする。
	l.OnlyResident = true
	if _, err := l.Localize(context.Background(), ws, q); !errors.Is(err, ErrResidentUnavailable) {
		t.Fatalf("常駐版だけのとき = %v", err)
	}
}

func TestLocalizeResidentTimeoutAndCrash(t *testing.T) {
	root, ws, q := newMap(t)
	l := newLocalizer(&fakeColmap{}, root)
	l.Timeout = 300 * time.Millisecond
	l.Resident = fakeResident("hang")
	defer l.Resident.Close()
	if _, err := l.Localize(context.Background(), ws, q); !errors.Is(err, ErrTimeout) {
		t.Fatalf("答えないとき = %v, want ErrTimeout", err)
	}
	if l.Resident.p.Running() {
		t.Fatal("時間切れの後もプロセスが残っている")
	}

	l.Timeout = 30 * time.Second
	l.Resident = fakeResident("crash")
	defer l.Resident.Close()
	for i := 0; i < 2; i++ { // 落ちても次の依頼で起動し直す（起動できないのとは違う）
		_, err := l.Localize(context.Background(), ws, q)
		if err == nil || errors.Is(err, ErrResidentUnavailable) {
			t.Fatalf("%d 回目: 落ちたとき = %v", i+1, err)
		}
	}
}

// TestResidentWithRealPycolmap は本物の vpsd.py を動かす（pycolmap の入った Python と地図があるときだけ）。
//
//	VPSD_TEST_PYTHON=/path/to/python VPSD_TEST_MAP=/path/to/scan go test ./internal/vps -run Real
//
// VPSD_TEST_MAP には database.db・sparse/0/・images/<VPSD_TEST_IMAGE（既定 frame_0080.jpg）> を置く。
func TestResidentWithRealPycolmap(t *testing.T) {
	python, dir := os.Getenv("VPSD_TEST_PYTHON"), os.Getenv("VPSD_TEST_MAP")
	if python == "" || dir == "" {
		t.Skip("VPSD_TEST_PYTHON と VPSD_TEST_MAP があるときだけ動かす")
	}
	image := os.Getenv("VPSD_TEST_IMAGE")
	if image == "" {
		image = "frame_0080.jpg"
	}
	r := NewResident(python, 4, nil)
	defer r.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	req := residentRequest{Model: dir + "/sparse/0", Database: dir + "/database.db", Image: dir + "/images/" + image,
		MaxImages: 60, NearImages: 6, MaxImageSize: 1600, MinInliers: 30}
	full, err := r.call(ctx, req)
	if err != nil || !full.Localized || full.Matches < 100 || full.Camera == nil {
		t.Fatalf("手がかり無し = %+v, %v", full, err)
	}
	req.Near = &residentNear{Position: full.Position, Forward: full.Forward}
	req.Camera = &reconstruction.Intrinsics{Width: full.Camera.Width, Height: full.Camera.Height, Fx: full.Camera.Fx, Fy: full.Camera.Fy, Cx: full.Camera.Cx, Cy: full.Camera.Cy}
	near, err := r.call(ctx, req)
	if err != nil || !near.Localized || near.ComparedImages != 6 {
		t.Fatalf("手がかり付き = %+v, %v", near, err)
	}
	d := 0.0
	for i := range 3 {
		d += (near.Position[i] - full.Position[i]) * (near.Position[i] - full.Position[i])
	}
	if d > 0.05*0.05 {
		t.Fatalf("手がかりの有無で位置が違う: %v と %v", full.Position, near.Position)
	}
	t.Logf("手がかり無し %v / 付き %v", full.Timings, near.Timings)
}
