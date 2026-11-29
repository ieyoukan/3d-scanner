package vps

// 常駐の位置合わせ（vpsd.py）を動かす係。プロセスの扱いは pyproc（起動・1 行 1 件の JSON・落ちたら起動し直す）。
//
// CLI の位置合わせ（vps.go）は、照合が「組の数によらない約 5 秒＋1 組 0.5 秒」かかる（地図 60 枚で約 40 秒）。
// 常駐版は Python（pycolmap・numpy）のプロセスを 1 つ起動したままにし、地図を読んだらメモリに置いたままにする。
// 起動に失敗したら 1 分の間は試さない（その間、VPS_ENGINE=auto なら CLI を使う）。

import (
	"context"
	_ "embed"
	"log/slog"
	"strconv"

	"github.com/ieyoukan/3d-scanner/server/internal/pyproc"
	"github.com/ieyoukan/3d-scanner/server/internal/reconstruction"
)

//go:embed vpsd.py
var vpsdScript string

// ErrResidentUnavailable は、常駐の位置合わせを起動できない（Python や pycolmap が無い等）ことを表す。
var ErrResidentUnavailable = pyproc.ErrUnavailable

// Resident は常駐の位置合わせのプロセスを 1 つ持つ。同時には 1 件だけ処理する。
type Resident struct {
	p *pyproc.Process
}

// NewResident は python で vpsd.py を動かす Resident を作る（まだ起動しない）。threads は特徴抽出と行列計算のスレッド数（0 は自動）。
func NewResident(python string, threads int, log *slog.Logger) *Resident {
	var env []string
	if threads > 0 {
		n := strconv.Itoa(threads)
		env = append(env, "VPSD_THREADS="+n, "OMP_NUM_THREADS="+n, "OPENBLAS_NUM_THREADS="+n)
	}
	return &Resident{p: pyproc.New("常駐の位置合わせ", python, vpsdScript, env, log)}
}

// Warm は前もって起動しておく（最初の位置合わせで Python と pycolmap の読み込みを待たないように）。
func (r *Resident) Warm() {
	if err := r.p.Warm(); err != nil {
		r.p.Log.Warn("常駐の位置合わせを起動できません。CLI の位置合わせを使います", "error", err)
	}
}

// Close はプロセスを止める。
func (r *Resident) Close() { r.p.Close() }

// residentRequest は vpsd.py への依頼。
type residentRequest struct {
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
	var res residentResponse
	err := r.p.Call(ctx, req, &res)
	return res, err
}
