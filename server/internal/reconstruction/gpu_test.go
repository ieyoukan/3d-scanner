package reconstruction

import (
	"context"
	"errors"
	"os"
	"path/filepath"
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
	gpu := config.Pipeline{ColmapUseGPU: true, SplatForceCPU: false, WorkerVariant: "cuda"}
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
		if name := GPUName(got); name != "NVIDIA GeForce GTX 1060 6GB" {
			t.Fatalf("GPUName = %q", name)
		}
	})
	t.Run("CUDA なしの COLMAP で COLMAP_USE_GPU なら止める", func(t *testing.T) {
		r := &smiRunner{out: found}
		if _, err := CheckGPU(ctx, r, gpu, Capabilities{ColmapGPU: false}); err == nil || !strings.Contains(err.Error(), "CUDA なし") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("CPU 版のイメージで 3DGS を GPU にすると止める（GPU の Pod でも）", func(t *testing.T) {
		r := &smiRunner{out: found}
		c := config.Pipeline{SplatForceCPU: false, WorkerVariant: "cpu"}
		if _, err := CheckGPU(ctx, r, c, Capabilities{}); err == nil || !strings.Contains(err.Error(), "CPU 版のイメージ") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("CUDA 版のイメージで nvidia-smi が無ければ止める", func(t *testing.T) {
		r := &smiRunner{err: errors.New("executable file not found")}
		if _, err := CheckGPU(ctx, r, gpu, Capabilities{ColmapGPU: true}); err == nil || !strings.Contains(err.Error(), "GPU が見つかりません") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("CUDA 版のイメージで GPU を 1 つも報告しなければ止める", func(t *testing.T) {
		r := &smiRunner{out: "\n"}
		if _, err := CheckGPU(ctx, r, gpu, Capabilities{ColmapGPU: true}); err == nil {
			t.Fatal("止まらなかった")
		}
	})
	t.Run("イメージの種類が分からなければ NVIDIA を前提にしない（HIP・Metal）", func(t *testing.T) {
		r := &smiRunner{err: errors.New("executable file not found")}
		c := config.Pipeline{ColmapUseGPU: true, SplatForceCPU: false}
		if got, err := CheckGPU(ctx, r, c, Capabilities{ColmapGPU: true}); err != nil || got != "" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
}

func TestSplatDevice(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, "splat.log")
	if got := splatDevice(log); got != "" {
		t.Fatalf("ログが無いのに %q", got)
	}
	// 作り直しで追記されたログでは、最後の「Using」を採る。
	os.WriteFile(log, []byte("$ opensplat ...\nUsing CPU\nStep 1: 0.3\n$ opensplat ...\nUsing CUDA\nStep 1: 0.2\n"), 0o644)
	if got := splatDevice(log); got != "CUDA" {
		t.Fatalf("got %q", got)
	}
	os.WriteFile(log, []byte("Step 1: Using CPU for something\n"), 0o644)
	if got := splatDevice(log); got != "" {
		t.Fatalf("行頭でない Using を拾った: %q", got)
	}
}
