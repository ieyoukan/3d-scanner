package httpapi

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"

	"github.com/ieyoukan/3d-scanner/server/internal/reconstruction"
	"github.com/ieyoukan/3d-scanner/server/internal/scan"
)

var scanFrameName = regexp.MustCompile(`^frame_([0-9]{4,9})\.(jpg|png)$`)

type frameUsage struct {
	Index      int    `json:"index"`
	PreviewURL string `json:"previewUrl"`
	// 未確定・データ欠損時は null。採用された SfM モデルにある写真だけ true。
	Registered *bool `json:"registered"`
	// MVS が作った奥行き画像の有無。旧スキャンや処理中は null。
	DepthMap *bool `json:"depthMap"`
}

func (s *Server) handleListFrames(w http.ResponseWriter, r *http.Request) {
	d, ok := s.lookup(w, r)
	if !ok {
		return
	}
	if d.Scan.Status == scan.StatusExpired || d.Scan.Status == scan.StatusCancelled {
		writeError(w, http.StatusGone, "frames_unavailable", "このスキャンの写真は削除されています。")
		return
	}
	ws, err := s.root.Scan(d.Scan.ID)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "写真が見つかりません。")
		return
	}
	files, err := os.ReadDir(ws.ImagesDir())
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "写真が見つかりません。")
		return
	}

	// 採用されたモデルのテキスト版は、既存のスキャンでも保存されている。
	var registered map[string]bool
	var depthMap map[string]bool
	for _, step := range d.Steps {
		if step.Name == scan.StepMVS && step.Status == scan.StepSucceeded {
			if raw, err := os.ReadFile(ws.DepthFramesPath()); err == nil {
				var names []string
				if json.Unmarshal(raw, &names) == nil && len(names) > 0 {
					depthMap = make(map[string]bool, len(names))
					for _, name := range names {
						depthMap[name] = true
					}
				}
			}
			break
		}
	}
	for _, step := range d.Steps {
		if step.Name != scan.StepSfM || step.Status != scan.StepSucceeded {
			continue
		}
		poses, err := reconstruction.ReadImagePoses(filepath.Join(ws.ModelTextDir(), "images.txt"), false)
		if err == nil && len(poses) > 0 {
			registered = make(map[string]bool, len(poses))
			for _, pose := range poses {
				registered[pose.Name] = true
			}
		}
		break
	}
	items := make([]frameUsage, 0, len(files))
	for _, f := range files {
		m := scanFrameName.FindStringSubmatch(f.Name())
		if m == nil || !f.Type().IsRegular() {
			continue
		}
		index, _ := strconv.Atoi(m[1])
		item := frameUsage{Index: index, PreviewURL: "/api/scans/" + d.Scan.ID + "/frames/" + f.Name()}
		if registered != nil {
			value := registered[f.Name()]
			item.Registered = &value
		}
		if depthMap != nil {
			value := depthMap[f.Name()]
			item.DepthMap = &value
		}
		items = append(items, item)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, struct {
		Items []frameUsage `json:"items"`
	}{items})
}

func (s *Server) handleFramePreview(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !scanFrameName.MatchString(name) {
		writeError(w, http.StatusNotFound, "not_found", "写真が見つかりません。")
		return
	}
	d, ok := s.lookup(w, r)
	if !ok {
		return
	}
	if d.Scan.Status == scan.StatusExpired || d.Scan.Status == scan.StatusCancelled {
		writeError(w, http.StatusGone, "frames_unavailable", "このスキャンの写真は削除されています。")
		return
	}
	ws, err := s.root.Scan(d.Scan.ID)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "写真が見つかりません。")
		return
	}
	file, err := ws.Resolve(filepath.Join("images", name))
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "写真が見つかりません。")
		return
	}
	f, err := os.Open(file)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "写真が見つかりません。")
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		writeError(w, http.StatusNotFound, "not_found", "写真が見つかりません。")
		return
	}
	// 元の写真をストリームで返す。写真一覧を開くたびにサーバーで複数枚を展開すると、
	// 大きな写真を含むスキャンで API のメモリを圧迫する。
	contentType := "image/jpeg"
	if filepath.Ext(name) == ".png" {
		contentType = "image/png"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "private, max-age=86400")
	http.ServeContent(w, r, name, fi.ModTime(), f)
}
