package vps

// 常駐の位置合わせ（vpsd.py）を動かす係。
//
// CLI の位置合わせ（vps.go）は、照合が「組の数によらない約 5 秒＋1 組 0.5 秒」かかる（地図 60 枚で約 40 秒）。
// 常駐版は Python（pycolmap・numpy）のプロセスを 1 つ起動したままにし、地図を読んだらメモリに置いたままにする。
// 手元（Mac、地図 66 枚）で、地図 60 枚と照合して約 4 秒、近い 6 枚なら約 1〜1.6 秒。位置は地図と 1cm 以内で合った。
//
// やり取り: 標準入力に 1 行 1 件の JSON を書き、標準出力から 1 行の JSON を読む（形は vpsd.py の先頭を参照）。
// 起動したら {"ready": true} を 1 行書くので、それを待ってから使う。
// プロセスが落ちた・時間切れになったら止めて、次の依頼で起動し直す。起動に失敗したら retryAfter の間は試さない
// （その間、VPS_ENGINE=auto なら CLI を使う）。

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ieyoukan/3d-scanner/server/internal/reconstruction"
)

//go:embed vpsd.py
var vpsdScript string

// ErrResidentUnavailable は、常駐の位置合わせを起動できない（Python や pycolmap が無い等）ことを表す。
var ErrResidentUnavailable = errors.New("常駐の位置合わせを起動できません")

const (
	residentStartTimeout = 60 * time.Second
	residentRetryAfter   = time.Minute
)

// Resident は常駐の位置合わせのプロセスを 1 つ持つ。同時には 1 件だけ処理する。
type Resident struct {
	log *slog.Logger
	// command はプロセスを作る（テストで差し替える）。
	command func() *exec.Cmd
	env     []string

	mu       sync.Mutex
	proc     *residentProc
	failedAt time.Time
	nextID   int64
	version  string
}

type residentProc struct {
	cmd   *exec.Cmd
	in    io.WriteCloser
	lines chan string
}

// NewResident は python で vpsd.py を動かす Resident を作る（まだ起動しない）。threads は特徴抽出と行列計算のスレッド数（0 は自動）。
func NewResident(python string, threads int, log *slog.Logger) *Resident {
	if log == nil {
		log = slog.Default()
	}
	env := []string{"PYTHONUNBUFFERED=1", "GLOG_minloglevel=1"}
	if threads > 0 {
		n := strconv.Itoa(threads)
		env = append(env, "VPSD_THREADS="+n, "OMP_NUM_THREADS="+n, "OPENBLAS_NUM_THREADS="+n)
	}
	return &Resident{
		log:     log,
		env:     env,
		command: func() *exec.Cmd { return exec.Command(python, "-c", vpsdScript) },
	}
}

// Warm は前もって起動しておく（最初の位置合わせで Python と pycolmap の読み込みを待たないように）。
func (r *Resident) Warm() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.ensure(); err != nil {
		r.log.Warn("常駐の位置合わせを起動できません。CLI の位置合わせを使います", "error", err)
	}
}

// Close はプロセスを止める。
func (r *Resident) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stop()
}

// residentRequest は vpsd.py への依頼。
type residentRequest struct {
	ID           int64                      `json:"id"`
	Model        string                     `json:"model"`
	Database     string                     `json:"database"`
	Image        string                     `json:"image"`
	Near         *residentNear              `json:"near,omitempty"`
	Camera       *reconstruction.Intrinsics `json:"camera,omitempty"`
	MaxImages    int                        `json:"maxImages"`
	NearImages   int                        `json:"nearImages"`
	MaxImageSize int                        `json:"maxImageSize"`
	MinInliers   int                        `json:"minInliers"`
}

type residentNear struct {
	Position [3]float64 `json:"position"`
	Forward  [3]float64 `json:"forward"`
}

// residentResponse は vpsd.py の答え。
type residentResponse struct {
	ID             int64                      `json:"id"`
	OK             bool                       `json:"ok"`
	Error          string                     `json:"error"`
	Localized      bool                       `json:"localized"`
	Position       [3]float64                 `json:"position"`
	Forward        [3]float64                 `json:"forward"`
	Down           [3]float64                 `json:"down"`
	Camera         *reconstruction.Intrinsics `json:"camera"`
	Matches        int                        `json:"matches"`
	ComparedImages int                        `json:"comparedImages"`
	MapImages      int                        `json:"mapImages"`
	Timings        map[string]float64         `json:"timings"`
	// CameraSource は採ったカメラ（map・given・estimated）、CameraTried は候補ごとの一致の数。
	CameraSource string         `json:"cameraSource"`
	CameraTried  map[string]int `json:"cameraTried"`
}

// call は 1 件を処理する。ctx が切れたらプロセスを止める（処理の途中で止める方法が無いため）。
func (r *Resident) call(ctx context.Context, req residentRequest) (residentResponse, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.ensure(); err != nil {
		return residentResponse{}, err
	}
	r.nextID++
	req.ID = r.nextID
	b, err := json.Marshal(req)
	if err != nil {
		return residentResponse{}, err
	}
	p := r.proc
	if _, err := p.in.Write(append(b, '\n')); err != nil {
		r.stop()
		return residentResponse{}, fmt.Errorf("常駐の位置合わせに依頼を渡せません: %w", err)
	}
	for {
		select {
		case <-ctx.Done():
			r.stop()
			return residentResponse{}, ctx.Err()
		case line, ok := <-p.lines:
			if !ok {
				r.stop()
				return residentResponse{}, errors.New("常駐の位置合わせが途中で止まりました")
			}
			var res residentResponse
			if err := json.Unmarshal([]byte(line), &res); err != nil || res.ID != req.ID {
				continue // 前の依頼の答えや、関係ない出力は読み飛ばす
			}
			if !res.OK {
				return res, fmt.Errorf("常駐の位置合わせが失敗しました: %s", res.Error)
			}
			return res, nil
		}
	}
}

// ensure はプロセスが無ければ起動し、準備ができるまで待つ。mu を持って呼ぶ。
func (r *Resident) ensure() error {
	if r.proc != nil {
		return nil
	}
	if !r.failedAt.IsZero() && time.Since(r.failedAt) < residentRetryAfter {
		return ErrResidentUnavailable
	}
	err := r.start()
	if err != nil {
		r.failedAt = time.Now()
		return fmt.Errorf("%w: %v", ErrResidentUnavailable, err)
	}
	r.failedAt = time.Time{}
	return nil
}

func (r *Resident) start() error {
	cmd := r.command()
	cmd.Env = append(os.Environ(), r.env...)
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	lines := make(chan string, 4)
	go func() {
		sc := bufio.NewScanner(out)
		sc.Buffer(make([]byte, 64*1024), 16<<20)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
	}()
	// Python の例外や COLMAP の警告は、ワーカーのログに出す（最後の数行は起動失敗の理由にも使う）。
	var tail tailLines
	go func() {
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			line := sc.Text()
			tail.add(line)
			r.log.Info("常駐の位置合わせ", "stderr", line)
		}
	}()
	p := &residentProc{cmd: cmd, in: in, lines: lines}
	timer := time.NewTimer(residentStartTimeout)
	defer timer.Stop()
	for {
		select {
		case <-timer.C:
			kill(p)
			return errors.New("起動が時間内に終わりませんでした")
		case line, ok := <-lines:
			if !ok {
				kill(p)
				return fmt.Errorf("起動してすぐ止まりました: %s", tail.String())
			}
			var ready struct {
				Ready   bool   `json:"ready"`
				Version string `json:"pycolmap"`
			}
			if json.Unmarshal([]byte(line), &ready) == nil && ready.Ready {
				r.proc = p
				r.version = ready.Version
				r.log.Info("常駐の位置合わせを起動しました", "pycolmap", ready.Version)
				return nil
			}
		}
	}
}

// stop はプロセスを止める。mu を持って呼ぶ。
func (r *Resident) stop() {
	if r.proc == nil {
		return
	}
	kill(r.proc)
	r.proc = nil
}

func kill(p *residentProc) {
	p.in.Close()
	if p.cmd.Process != nil {
		p.cmd.Process.Kill()
	}
	go func() {
		for range p.lines { // 読み残しを捨てて、読み取りの goroutine を終わらせる
		}
		p.cmd.Wait() // 終わるのを待って片付ける（ここでは待たない）
	}()
}

// tailLines は最後の数行だけを覚える。
type tailLines struct {
	mu    sync.Mutex
	lines []string
}

func (t *tailLines) add(s string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.lines = append(t.lines, s)
	if len(t.lines) > 5 {
		t.lines = t.lines[1:]
	}
}

func (t *tailLines) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.Join(t.lines, " / ")
}
