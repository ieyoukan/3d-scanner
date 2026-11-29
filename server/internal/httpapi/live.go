package httpapi

// 撮りながら作る（ライブの SfM）の API。写真は届くたびに作業場所（<DATA_DIR>/live/<id>）に置き、ワーカーに知らせる。
// ワーカーが地図を育て、状態（status.json）と点群（points.bin）を書く。API はそれをそのまま返す。
//
//	POST   /api/live              作業場所を作る（201 {id, maxImages}）
//	POST   /api/live/{id}/frames  写真（項目 "images"、1 回に 12 枚まで）を足す（202 {images}）
//	GET    /api/live/{id}         いまの状態（届いた枚数・地図に入った枚数・点の数・版・処理中か）
//	GET    /api/live/{id}/points  点群（バイナリ。形は live/livemap.py の write_points）。まだ無ければ 404
//	DELETE /api/live/{id}         作業場所を消す（撮り終えた・やめた）。消さなくても 30 分で消える

import (
	"errors"
	"mime"
	"net/http"
	"os"
	"sync"

	"github.com/ieyoukan/3d-scanner/server/internal/live"
	"github.com/ieyoukan/3d-scanner/server/internal/scan"
	"github.com/ieyoukan/3d-scanner/server/internal/upload"
	"github.com/ieyoukan/3d-scanner/server/internal/workspace"
)

// LiveNotifier はワーカーに「撮りながら作る」の写真が届いたことを知らせる
// （ROLE=all では同じプロセスの *live.Manager、ROLE=api ではワーカーの内部 API を呼ぶクライアント）。
type LiveNotifier interface {
	NotifyLive(id string)
}

const (
	// maxLiveSessions は同時に作れる作業場所の数（ワーカーは 1 件ずつ育てるので、多くても遅くなるだけ）。
	maxLiveSessions = 4
	// maxLivePerUpload は 1 回に受け取る写真の数。
	maxLivePerUpload = 12
)

// liveLocks は作業場所ごとの順番待ち（写真の番号が重ならないように、同じ作業場所への受け取りを 1 件ずつにする）。
var liveLocks sync.Map

// SetLive は撮りながら作るを使えるようにする（nil なら使えない）。
func (s *Server) SetLive(n LiveNotifier) { s.live = n }

func (s *Server) liveOf(w http.ResponseWriter, r *http.Request) (*workspace.Live, bool) {
	if s.live == nil {
		writeError(w, http.StatusServiceUnavailable, "live_unavailable", "撮りながら作るは、このサーバーでは使えません。")
		return nil, false
	}
	l, err := s.root.Live(r.PathValue("id"))
	if err != nil || !l.Exists() {
		writeError(w, http.StatusNotFound, "not_found", "撮りながら作るの作業場所が見つかりません（30 分たって片付けられた可能性があります）。")
		return nil, false
	}
	return l, true
}

func (s *Server) handleCreateLive(w http.ResponseWriter, r *http.Request) {
	if s.live == nil {
		writeError(w, http.StatusServiceUnavailable, "live_unavailable", "撮りながら作るは、このサーバーでは使えません。")
		return
	}
	if ids, err := s.root.ListLive(); err == nil && len(ids) >= maxLiveSessions {
		writeError(w, http.StatusTooManyRequests, "too_many_live", "撮りながら作るを同時に使える数を超えています。少し待ってからお試しください。")
		return
	}
	id, err := scan.NewID()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "サーバー内部でエラーが発生しました。")
		return
	}
	l, _ := s.root.Live(id)
	if err := l.Create(); err != nil {
		s.log.Error("撮りながら作るの作業場所を作れません", "error", err)
		writeError(w, http.StatusInternalServerError, "internal", "サーバー内部でエラーが発生しました。")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"id": id, "maxImages": s.cfg.Limits.MaxSceneImages})
}

func (s *Server) handleLiveFrames(w http.ResponseWriter, r *http.Request) {
	l, ok := s.liveOf(w, r)
	if !ok {
		return
	}
	if mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mediaType != "multipart/form-data" {
		writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "multipart/form-data で送信してください。")
		return
	}
	lock, _ := liveLocks.LoadOrStore(l.ID(), &sync.Mutex{})
	mu := lock.(*sync.Mutex)
	mu.Lock()
	defer mu.Unlock()

	have := l.NumImages()
	room := s.cfg.Limits.MaxSceneImages - have
	if room <= 0 {
		writeError(w, http.StatusConflict, "live_full", "撮りながら作るの上限の枚数に達しました。")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, int64(maxLivePerUpload)*s.cfg.Limits.MaxImageBytes+64*1024)
	mr, err := r.MultipartReader()
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_upload", "アップロードの形式が正しくありません。")
		return
	}
	_, err = upload.ReceiveWith(mr, l.ImagesDir(), s.cfg.Limits, upload.Options{
		FirstNumber: have + 1, MinImages: 1, MaxImages: min(maxLivePerUpload, room),
	})
	if err != nil {
		var ue *upload.Error
		if errors.As(err, &ue) {
			writeError(w, ue.Status, ue.Code, ue.Message)
			return
		}
		s.log.Error("撮りながら作るの写真を保存できません", "error", err)
		writeError(w, http.StatusInternalServerError, "internal", "写真を受け取れませんでした。")
		return
	}
	s.live.NotifyLive(l.ID())
	writeJSON(w, http.StatusAccepted, map[string]int{"images": l.NumImages()})
}

func (s *Server) handleGetLive(w http.ResponseWriter, r *http.Request) {
	l, ok := s.liveOf(w, r)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, live.ReadStatus(l))
}

func (s *Server) handleLivePoints(w http.ResponseWriter, r *http.Request) {
	l, ok := s.liveOf(w, r)
	if !ok {
		return
	}
	f, err := os.Open(l.PointsPath())
	if err != nil {
		writeError(w, http.StatusNotFound, "not_ready", "まだ形ができていません。")
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "点群を読めませんでした。")
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "points.bin", fi.ModTime(), f)
}

func (s *Server) handleDeleteLive(w http.ResponseWriter, r *http.Request) {
	l, ok := s.liveOf(w, r)
	if !ok {
		return
	}
	if err := l.Remove(); err != nil {
		s.log.Error("撮りながら作るの作業場所を消せません", "error", err)
		writeError(w, http.StatusInternalServerError, "internal", "消せませんでした。")
		return
	}
	liveLocks.Delete(l.ID())
	w.WriteHeader(http.StatusNoContent)
}
