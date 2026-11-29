package pyproc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
)

// TestHelperProcess は偽の常駐プロセス。依頼の "word" を大文字にして返す。"fail" なら ok=false。
func TestHelperProcess(t *testing.T) {
	if os.Getenv("PYPROC_FAKE") != "1" {
		return
	}
	fmt.Println(`{"ready": true, "pycolmap": "fake"}`)
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct {
			ID   int64  `json:"id"`
			Word string `json:"word"`
		}
		json.Unmarshal(sc.Bytes(), &req)
		fmt.Println(`{"id": 0, "ok": true, "word": "関係ない答え"}`)
		if req.Word == "fail" {
			fmt.Printf("{\"id\": %d, \"ok\": false, \"error\": \"ValueError: だめ\"}\n", req.ID)
			continue
		}
		fmt.Printf("{\"id\": %d, \"ok\": true, \"word\": %q}\n", req.ID, strings.ToUpper(req.Word))
	}
	os.Exit(0)
}

func fake() *Process {
	p := New("テスト用", "unused", "", []string{"PYPROC_FAKE=1"}, nil)
	p.Command = func() *exec.Cmd { return exec.Command(os.Args[0], "-test.run=^TestHelperProcess$") }
	return p
}

func TestCall(t *testing.T) {
	p := fake()
	defer p.Close()
	var out struct {
		Word string `json:"word"`
	}
	for _, w := range []string{"abc", "xyz"} {
		if err := p.Call(context.Background(), map[string]string{"word": w}, &out); err != nil || out.Word != strings.ToUpper(w) {
			t.Fatalf("Call(%q) = %+v, %v", w, out, err)
		}
	}
	if err := p.Call(context.Background(), map[string]string{"word": "fail"}, &out); err == nil || !strings.Contains(err.Error(), "ValueError: だめ") {
		t.Fatalf("ok=false のとき = %v", err)
	}
	if !p.Running() {
		t.Fatal("失敗を答えただけで止めてはいけない")
	}
	if err := p.Call(context.Background(), []int{1}, &out); err == nil {
		t.Fatal("オブジェクトでない依頼を受け付けた")
	}
}

func TestUnavailable(t *testing.T) {
	p := New("無い Python", "/nonexistent/python", "", nil, nil)
	var out struct{}
	if err := p.Call(context.Background(), struct{}{}, &out); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("起動できないとき = %v", err)
	}
	// しばらくは起動を試さない。
	if err := p.Warm(); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("2 回目 = %v", err)
	}
}
