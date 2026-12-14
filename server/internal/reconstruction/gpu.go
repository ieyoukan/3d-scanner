package reconstruction

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/ieyoukan/3d-scanner/server/internal/cmdrun"
	"github.com/ieyoukan/3d-scanner/server/internal/config"
)

// GPUWanted は、設定が GPU を使うことを求めているか（COLMAP の SIFT か、OpenSplat の学習）。
func GPUWanted(cfg config.Pipeline) bool { return cfg.ColmapUseGPU || !cfg.SplatForceCPU }

// DetectGPU は nvidia-smi で GPU を調べ、先頭の GPU の「名前, ドライバーの版」を返す。
// nvidia-smi は NVIDIA のコンテナランタイムが差し込む（NVIDIA_DRIVER_CAPABILITIES に utility）。
//
// 失敗条件: nvidia-smi を実行できない（NVIDIA のランタイムで起動していない、ドライバーが無い）／
// GPU を 1 つも報告しない。
func DetectGPU(ctx context.Context, run cmdrun.Runner) (string, error) {
	res, err := run.Run(ctx, cmdrun.Command{
		Name:    "nvidia-smi",
		Args:    []string{"--query-gpu=name,driver_version", "--format=csv,noheader"},
		Timeout: 30 * time.Second,
	})
	if err != nil {
		return "", fmt.Errorf("nvidia-smi を実行できません: %w", err)
	}
	for line := range strings.SplitSeq(res.OutputTail, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			return line, nil
		}
	}
	return "", errors.New("nvidia-smi が GPU を 1 つも報告しません")
}

// CheckGPU は、GPU を使う設定のときに GPU が本当に使えるかを確かめ、見つけた GPU を返す。
// GPU を使わない設定なら何も調べずに "" を返す。
//
// 黙って CPU に落ちると、遅いだけで動いてしまい、GPU が使われていないことに気づけない
// （2026-12 に、GPU を載せたノードで CPU 版のイメージが動き続けていた）。だから起動を止めて理由を出す。
//
// 失敗条件: COLMAP_USE_GPU なのに COLMAP が CUDA なしでビルドされている／GPU が見つからない。
func CheckGPU(ctx context.Context, run cmdrun.Runner, cfg config.Pipeline, caps Capabilities) (string, error) {
	if !GPUWanted(cfg) {
		return "", nil
	}
	if cfg.ColmapUseGPU && !caps.ColmapGPU {
		return "", errors.New("COLMAP_USE_GPU=true ですが、この COLMAP は CUDA なしでビルドされています" +
			"（CUDA 版のイメージ 3d-scanner-worker-cuda を使うか、COLMAP_USE_GPU を false にする）")
	}
	gpu, err := DetectGPU(ctx, run)
	if err != nil {
		return "", fmt.Errorf("GPU を使う設定（COLMAP_USE_GPU=%t、SPLAT_FORCE_CPU=%t）ですが、GPU が見つかりません"+
			"（Pod が nvidia.com/gpu を要求し、runtimeClassName: nvidia で動いているか）: %w",
			cfg.ColmapUseGPU, cfg.SplatForceCPU, err)
	}
	return gpu, nil
}
