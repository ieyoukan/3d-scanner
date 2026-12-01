// Package live は「撮りながら作る」（ライブの SfM）のワーカー側の係。
//
// 撮影中に写真が届くたびに（API から Notify）、その作業場所に印を付け、1 件ずつ livemap.py（常駐の Python。
// pycolmap）に「地図を育てて」と頼む。処理している間に届いた写真は、次の回にまとめて足す（届く速さに
// 処理が追いつかなくても、待ち行列が伸びない）。結果は作業場所の status.json に書き、点群は livemap.py が
// points.bin に書く。API はそれをそのまま画面に返す。
//
// 手元（Mac）で、本番のスキャンの写真（720×1600）を 4 枚ずつ届けると、1 回 1〜2 秒で地図が育つ（40 枚中 27 枚が
// 登録。白い壁の写真は元のスキャンと同じく入らない）。速くするために、写真は長辺 maxImageSize に縮めて特徴を取り、
// SfM は前の回までの写真の位置を動かさない（livemap.py）。この 2 つが無いと 1 回最長 12 秒かかり、動画で撮ると
// （1 秒に 3 枚届く）遅れがたまっていった。
//
// 何も届かなくなって idleAfter たった作業場所は消す（撮るのをやめた・画面を閉じた）。
// 知らせ（Notify）は届かないこともある（API からの送りっぱなし・ワーカーの再起動）ので、sweepEvery ごとに
// 「届いた枚数 > 扱った枚数」の作業場所を拾い直す。
package live

import (
	"context"
	_ "embed"
	"encoding/json"
	"log/slog"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/ieyoukan/3d-scanner/server/internal/pyproc"
	"github.com/ieyoukan/3d-scanner/server/internal/workspace"
)

//go:embed livemap.py
var livemapScript string

const (
	// updateTimeout は 1 回の更新の制限時間。
	updateTimeout = 5 * time.Minute
	// idleAfter はこの間なにも届かなければ作業場所を消す時間。
	idleAfter = 30 * time.Minute
	// maxPoints は画面に渡す点の上限。
	maxPoints = 30000
	// sweepEvery は、まだ足していない写真のある作業場所を拾い直す間隔。
	sweepEvery = 15 * time.Second
	// maxImageSize は特徴を取るときの写真の長辺（ふだんの SfM の 1600 より小さい）。プレビューなので点が減っても
	// 速さを取る（手元で 40 枚の合計 20.9 秒 → 12.3 秒、点は約半分、地図に入る写真の枚数は同じ）。
	maxImageSize = 1024
)

// Status は作業場所の status.json。API がそのまま画面に返す。
type Status struct {
	// Images は届いた写真、Registered は地図に入った写真の枚数、Points は 3D 点の数。
	Images     int `json:"images"`
	Registered int `json:"registered"`
	Points     int `json:"points"`
	// Version は points.bin の版（育つたびに 1 増える。画面は変わったときだけ読み直す）。
	Version int `json:"version"`
	// Processed は直近の更新で扱った写真の枚数（Images より少なければ、まだ足していない写真がある）。
	Processed int `json:"processed"`
	// Working は地図を育てている最中。
	Working bool `json:"working"`
	// Seconds は直近の 1 回にかかった秒数。
	Seconds float64 `json:"seconds"`
	// Error は直近の失敗（そのまま画面に出せる説明）。
	Error string `json:"error,omitempty"`
	// UpdatedAt は status.json を書いた時刻。
	UpdatedAt time.Time `json:"updatedAt"`
}

// ReadStatus は作業場所の状態を読む（まだ無ければ届いた枚数だけ）。
func ReadStatus(l *workspace.Live) Status {
	var st Status
	if b, err := os.ReadFile(l.StatusPath()); err == nil {
		json.Unmarshal(b, &st)
	}
	st.Images = l.NumImages()
	return st
}

// Manager は撮りながら作るの係。
type Manager struct {
	root      *workspace.Root
	proc      *pyproc.Process
	log       *slog.Logger
	imageSize int

	mu    sync.Mutex
	dirty map[string]bool
	wake  chan struct{}
}

// New は Manager を作る。python は pycolmap の入った Python、threads は COLMAP のスレッド数（0 は自動）、
// imageSize はふだんの SfM の写真の長辺（これと maxImageSize の小さい方を使う。0 は maxImageSize）。
func New(root *workspace.Root, python string, threads, imageSize int, log *slog.Logger) *Manager {
	if log == nil {
		log = slog.Default()
	}
	var env []string
	if threads > 0 {
		env = append(env, "LIVEMAP_THREADS="+strconv.Itoa(threads))
	}
	return &Manager{
		root:      root,
		proc:      pyproc.New("撮りながら作る", python, livemapScript, env, log),
		log:       log,
		imageSize: liveImageSize(imageSize),
		dirty:     map[string]bool{},
		wake:      make(chan struct{}, 1),
	}
}

// liveImageSize は特徴を取るときの写真の長辺。
func liveImageSize(configured int) int {
	if configured > 0 && configured < maxImageSize {
		return configured
	}
	return maxImageSize
}

// NotifyLive は Notify と同じ（httpapi.LiveNotifier を満たす）。
func (m *Manager) NotifyLive(id string) { m.Notify(id) }

// Notify は id の作業場所に写真が届いたことを知らせる。
func (m *Manager) Notify(id string) {
	m.mu.Lock()
	m.dirty[id] = true
	m.mu.Unlock()
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// Run は ctx が切れるまで、印の付いた作業場所を 1 件ずつ育てる。
func (m *Manager) Run(ctx context.Context) {
	defer m.proc.Close()
	clean := time.NewTicker(5 * time.Minute)
	defer clean.Stop()
	sweep := time.NewTicker(sweepEvery)
	defer sweep.Stop()
	m.sweep() // 前のプロセスが育てきれずに止まった作業場所
	for {
		if id, ok := m.next(); ok {
			m.update(ctx, id)
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-m.wake:
		case <-clean.C:
			m.cleanIdle()
		case <-sweep.C:
			m.sweep()
		}
	}
}

// next は印の付いた作業場所を 1 つ取り出す（印は外す。処理中に届けば、また印が付く）。
func (m *Manager) next() (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id := range m.dirty {
		delete(m.dirty, id)
		return id, true
	}
	return "", false
}

// livemapResponse は livemap.py の答え。
type livemapResponse struct {
	Images     int                `json:"images"`
	Registered int                `json:"registered"`
	Points     int                `json:"points"`
	Version    int                `json:"version"`
	Timings    map[string]float64 `json:"timings"`
}

func (m *Manager) update(ctx context.Context, id string) {
	l, err := m.root.Live(id)
	if err != nil || !l.Exists() {
		return // 消された
	}
	st := ReadStatus(l)
	st.Working = true
	st.Error = ""
	m.writeStatus(l, st)

	start := time.Now()
	runCtx, cancel := context.WithTimeout(ctx, updateTimeout)
	defer cancel()
	var res livemapResponse
	processed := l.NumImages()
	err = m.proc.Call(runCtx, map[string]any{
		"cmd": "update", "dir": l.Dir(), "maxImageSize": m.imageSize, "maxPoints": maxPoints,
	}, &res)
	if !l.Exists() {
		return // 処理している間に消された
	}
	st = ReadStatus(l)
	st.Working = false
	st.Seconds = time.Since(start).Seconds()
	if err != nil {
		m.log.Warn("撮りながら作るの更新に失敗", "live", id, "error", err)
		st.Error = "形を作れませんでした（サーバーの問題）。撮り続ければ、次の写真でもう一度試します。"
	} else {
		st.Registered, st.Points, st.Version, st.Processed = res.Registered, res.Points, res.Version, processed
		m.log.Info("撮りながら作る", "live", id, "images", res.Images, "registered", res.Registered,
			"points", res.Points, "timings", res.Timings)
	}
	m.writeStatus(l, st)
}

// writeStatus は status.json を書く（一時ファイルに書いてから名前を変える）。
func (m *Manager) writeStatus(l *workspace.Live, st Status) {
	st.UpdatedAt = time.Now().UTC()
	b, _ := json.Marshal(st)
	tmp := l.StatusPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o640); err == nil {
		os.Rename(tmp, l.StatusPath())
	}
}

// sweep は、まだ足していない写真のある作業場所に印を付ける。
func (m *Manager) sweep() {
	ids, err := m.root.ListLive()
	if err != nil {
		return
	}
	for _, id := range ids {
		if l, err := m.root.Live(id); err == nil {
			if st := ReadStatus(l); st.Images > st.Processed && !st.Working {
				m.Notify(id)
			}
		}
	}
}

// cleanIdle は、なにも届かなくなって idleAfter たった作業場所を消す。
func (m *Manager) cleanIdle() {
	ids, err := m.root.ListLive()
	if err != nil {
		return
	}
	for _, id := range ids {
		l, err := m.root.Live(id)
		if err != nil {
			continue
		}
		if time.Since(l.LastActivity()) > idleAfter {
			if err := l.Remove(); err == nil {
				m.log.Info("撮りながら作るの作業場所を片付けました", "live", id)
			}
		}
	}
}
