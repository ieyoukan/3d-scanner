package reconstruction

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// ReadRegisteredImageNames は、後段が使うCOLMAPモデルの images.bin から登録写真を読む。
// ヘッダーの後に、1枚ずつ姿勢・ファイル名・2D観測点が並ぶ。観測点の座標は必要ないので読み飛ばす。
func ReadRegisteredImageNames(modelDir string) ([]string, error) {
	f, err := os.Open(filepath.Join(modelDir, "images.bin"))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}

	const poseSize = 4 + 7*8 + 4  // ID、四元数と並進、カメラID
	const observationSize = 3 * 8 // x、y、3D点のID
	r := bufio.NewReader(f)
	var count uint64
	if err := binary.Read(r, binary.LittleEndian, &count); err != nil {
		return nil, err
	}
	if count > uint64((info.Size()-8)/(poseSize+1+8)) {
		return nil, fmt.Errorf("COLMAPの登録写真数がファイルサイズと一致しません")
	}
	var names []string
	for range count {
		if _, err := r.Discard(poseSize); err != nil {
			return nil, err
		}
		name, err := r.ReadSlice(0)
		if err != nil {
			return nil, err
		}
		if len(name) < 2 {
			return nil, fmt.Errorf("COLMAPの登録写真にファイル名がありません")
		}
		names = append(names, string(name[:len(name)-1]))
		var observations uint64
		if err := binary.Read(r, binary.LittleEndian, &observations); err != nil {
			return nil, err
		}
		next, err := f.Seek(0, io.SeekCurrent)
		if err != nil {
			return nil, err
		}
		next -= int64(r.Buffered())
		if observations > uint64((info.Size()-next)/observationSize) {
			return nil, fmt.Errorf("COLMAPの観測点数がファイルサイズと一致しません")
		}
		if _, err := f.Seek(next+int64(observations)*observationSize, io.SeekStart); err != nil {
			return nil, err
		}
		r.Reset(f)
	}
	return names, nil
}
