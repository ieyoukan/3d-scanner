// Package pyproc は、常駐させた Python のプロセス（pycolmap を使う処理）と 1 行 1 件の JSON でやり取りする。
//
// 使っているもの: 常駐の位置合わせ（vps/vpsd.py）と、撮りながら作る（live/livemap.py）。
// どちらも Python と pycolmap の読み込みに数秒かかり、地図などをメモリに置いたままにしたいので、
// 1 回ごとに起動せず、プロセスを 1 つ起動したままにする。
//
// やり取り:
//   - 起動したら、プロセスは {"ready": true, "pycolmap": "<版>"} を 1 行書く。それを待ってから使う
//   - 依頼は 1 行の JSON。Call が "id" を足して書く。答えは同じ "id" と "ok"（false なら "error"）を持つ 1 行の JSON
//   - 同時には 1 件だけ（Call は順番待ちする）
//   - 落ちた・時間切れ（ctx が切れた）なら止めて、次の依頼で起動し直す。起動に失敗したら RetryAfter の間は試さない
package pyproc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// ErrUnavailable は、プロセスを起動できない（Python や pycolmap が無い等）ことを表す。
var ErrUnavailable = errors.New("常駐の処理を起動できません")

// Process は常駐させる Python のプロセス 1 つ。
type Process struct {
	// Name はログに出す名前。
	Name string
	// Command はプロセスを作る（テストで差し替える）。Env は足す環境変数。
	Command func() *exec.Cmd
	Env     []string
	Log     *slog.Logger
	// StartTimeout は起動（ready の 1 行）を待つ時間、RetryAfter は起動に失敗した後に試さない時間。
	StartTimeout time.Duration
	RetryAfter   time.Duration

	mu       sync.Mutex
	proc     *running
	failedAt time.Time
	nextID   int64
	version  string
}

type running struct {
	cmd   *exec.Cmd
	in    io.WriteCloser
	lines chan string
}

// New は python -c script を動かす Process を作る（まだ起動しない）。
func New(name, python, script string, env []string, log *slog.Logger) *Process {
	if log == nil {
		log = slog.Default()
	}
	return &Process{
		Name:         name,
		Command:      func() *exec.Cmd { return exec.Command(python, "-c", script) },
		Env:          append([]string{"PYTHONUNBUFFERED=1", "GLOG_minloglevel=1"}, env...),
		Log:          log,
		StartTimeout: 60 * time.Second,
		RetryAfter:   time.Minute,
	}
}

// Warm は前もって起動しておく（最初の依頼で Python と pycolmap の読み込みを待たないように）。
func (p *Process) Warm() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.ensure()
}

// Close はプロセスを止める。
func (p *Process) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stop()
}

// Running はプロセスが動いているか。
func (p *Process) Running() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.proc != nil
}

// header は答えの共通の項目。
type header struct {
	ID    int64  `json:"id"`
	OK    bool   `json:"ok"`
	Error string `json:"error"`
}

// Call は依頼 req（JSON のオブジェクトになるもの）を渡し、答えを resp に読む。
// ctx が切れたらプロセスを止める（処理の途中で止める方法が無いため）。
func (p *Process) Call(ctx context.Context, req any, resp any) error {
	body, err := json.Marshal(req)
	if err != nil {
		return err
	}
	if len(body) < 2 || body[0] != '{' {
		return errors.New("依頼は JSON のオブジェクトにしてください")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.ensure(); err != nil {
		return err
	}
	p.nextID++
	id := p.nextID
	line := fmt.Sprintf(`{"id":%d`, id)
	if string(body) != "{}" {
		line += "," + string(body[1:])
	} else {
		line += "}"
	}
	r := p.proc
	if _, err := io.WriteString(r.in, line+"\n"); err != nil {
		p.stop()
		return fmt.Errorf("%s に依頼を渡せません: %w", p.Name, err)
	}
	for {
		select {
		case <-ctx.Done():
			p.stop()
			return ctx.Err()
		case out, ok := <-r.lines:
			if !ok {
				p.stop()
				return fmt.Errorf("%s が途中で止まりました", p.Name)
			}
			var h header
			if err := json.Unmarshal([]byte(out), &h); err != nil || h.ID != id {
				continue // 前の依頼の答えや、関係ない出力は読み飛ばす
			}
			if !h.OK {
				return fmt.Errorf("%s が失敗しました: %s", p.Name, h.Error)
			}
			return json.Unmarshal([]byte(out), resp)
		}
	}
}

// ensure はプロセスが無ければ起動し、準備ができるまで待つ。mu を持って呼ぶ。
func (p *Process) ensure() error {
	if p.proc != nil {
		return nil
	}
	if !p.failedAt.IsZero() && time.Since(p.failedAt) < p.RetryAfter {
		return ErrUnavailable
	}
	if err := p.start(); err != nil {
		p.failedAt = time.Now()
		return fmt.Errorf("%w（%s）: %v", ErrUnavailable, p.Name, err)
	}
	p.failedAt = time.Time{}
	return nil
}

func (p *Process) start() error {
	cmd := p.Command()
	cmd.Env = append(os.Environ(), p.Env...)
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
			p.Log.Info(p.Name, "stderr", line)
		}
	}()
	r := &running{cmd: cmd, in: in, lines: lines}
	timer := time.NewTimer(p.StartTimeout)
	defer timer.Stop()
	for {
		select {
		case <-timer.C:
			kill(r)
			return errors.New("起動が時間内に終わりませんでした")
		case line, ok := <-lines:
			if !ok {
				kill(r)
				return fmt.Errorf("起動してすぐ止まりました: %s", tail.String())
			}
			var ready struct {
				Ready   bool   `json:"ready"`
				Version string `json:"pycolmap"`
			}
			if json.Unmarshal([]byte(line), &ready) == nil && ready.Ready {
				p.proc = r
				p.version = ready.Version
				p.Log.Info(p.Name+"を起動しました", "pycolmap", ready.Version)
				return nil
			}
		}
	}
}

// stop はプロセスを止める。mu を持って呼ぶ。
func (p *Process) stop() {
	if p.proc == nil {
		return
	}
	kill(p.proc)
	p.proc = nil
}

func kill(r *running) {
	r.in.Close()
	if r.cmd.Process != nil {
		r.cmd.Process.Kill()
	}
	go func() {
		for range r.lines { // 読み残しを捨てて、読み取りの goroutine を終わらせる
		}
		r.cmd.Wait() // 終わるのを待って片付ける（ここでは待たない）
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
