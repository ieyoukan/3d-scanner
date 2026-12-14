package reconstruction

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/ieyoukan/3d-scanner/server/internal/cmdrun"
	"github.com/ieyoukan/3d-scanner/server/internal/config"
)

// smiRunner は nvidia-smi だけを演じる。
type smiRunner struct {
	out   string
	err   error
	calls int
}

func (r *smiRunner) Run(_ context.Context, cmd cmdrun.Command) (cmdrun.Result, error) {
	r.calls++
	if cmd.Name != "nvidia-smi" {
		return cmdrun.Result{}, errors.New("nvidia-smi 以外は呼ばれないはず: " + cmd.Name)
	}
	return cmdrun.Result{OutputTail: r.out}, r.err
}

func TestCheckGPU(t *testing.T) {
	ctx := context.Background()
	cpu := config.Pipeline{SplatForceCPU: true}
	gpu := config.Pipeline{ColmapUseGPU: true, SplatForceCPU: false}
	found := "NVIDIA GeForce GTX 1060 6GB, 580.196.07\n"

	t.Run("GPU を使わない設定なら調べない", func(t *testing.T) {
		r := &smiRunner{err: errors.New("呼ばれないはず")}
		if got, err := CheckGPU(ctx, r, cpu, Capabilities{}); err != nil || got != "" || r.calls != 0 {
			t.Fatalf("got %q, %v, calls %d", got, err, r.calls)
		}
	})
	t.Run("GPU があれば名前とドライバーの版", func(t *testing.T) {
		r := &smiRunner{out: "\n" + found + "NVIDIA GeForce GTX 1070, 580.196.07\n"}
		got, err := CheckGPU(ctx, r, gpu, Capabilities{ColmapGPU: true})
		if err != nil || got != "NVIDIA GeForce GTX 1060 6GB, 580.196.07" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("CUDA なしの COLMAP で COLMAP_USE_GPU なら止める", func(t *testing.T) {
		r := &smiRunner{out: found}
		if _, err := CheckGPU(ctx, r, gpu, Capabilities{ColmapGPU: false}); err == nil || !strings.Contains(err.Error(), "CUDA なし") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("nvidia-smi が無ければ止める", func(t *testing.T) {
		r := &smiRunner{err: errors.New("executable file not found")}
		if _, err := CheckGPU(ctx, r, gpu, Capabilities{ColmapGPU: true}); err == nil || !strings.Contains(err.Error(), "GPU が見つかりません") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("GPU を 1 つも報告しなければ止める", func(t *testing.T) {
		r := &smiRunner{out: "\n"}
		if _, err := CheckGPU(ctx, r, gpu, Capabilities{ColmapGPU: true}); err == nil {
			t.Fatal("止まらなかった")
		}
	})
	t.Run("3DGS だけ GPU でも調べる", func(t *testing.T) {
		r := &smiRunner{out: found}
		if got, err := CheckGPU(ctx, r, config.Pipeline{SplatForceCPU: false}, Capabilities{}); err != nil || got == "" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
}
