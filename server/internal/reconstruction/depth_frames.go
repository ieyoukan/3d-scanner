package reconstruction

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/ieyoukan/3d-scanner/server/internal/workspace"
)

// saveDepthFrames は dense/ の掃除前に、奥行き画像が作られた写真の名前を保存する。
// 点群の統合やテクスチャに使われた画素は、この記録からは分からない。
func saveDepthFrames(ws *workspace.Scan, kind MeshKind) error {
	dir := filepath.Join(ws.DenseDir(), "stereo", "depth_maps")
	if kind == MeshKindOpenMVS {
		dir = filepath.Join(ws.DenseDir(), openMVSDirName)
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var names []string
	for _, file := range files {
		if !file.Type().IsRegular() {
			continue
		}
		if kind == MeshKindOpenMVS {
			if !strings.HasSuffix(file.Name(), ".dmap") {
				continue
			}
			name, err := openMVSDepthImage(filepath.Join(dir, file.Name()))
			if err != nil {
				return err
			}
			names = append(names, name)
		} else if name, ok := strings.CutSuffix(file.Name(), ".geometric.bin"); ok {
			names = append(names, name)
		}
	}
	// ファイルを確認できないときは、全写真が未生成とは扱わない。
	if len(names) == 0 {
		return nil
	}
	data, err := json.Marshal(names)
	if err != nil {
		return err
	}
	return os.WriteFile(ws.DepthFramesPath(), data, 0o640)
}

// OpenMVS 2.4 の .dmap では、28バイトの DR ヘッダーに続いて
// 相対パスの長さ（uint16、little-endian）と画像の相対パスが書かれる。
func openMVSDepthImage(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	var header [30]byte
	if _, err := io.ReadFull(f, header[:]); err != nil {
		return "", err
	}
	size := binary.LittleEndian.Uint16(header[28:])
	if string(header[:2]) != "DR" || header[2]&1 == 0 || size == 0 || size > 4096 {
		return "", fmt.Errorf("奥行き画像のヘッダーが不正です: %s", filepath.Base(path))
	}
	name := make([]byte, size)
	if _, err := io.ReadFull(f, name); err != nil {
		return "", err
	}
	return filepath.Base(string(name)), nil
}
