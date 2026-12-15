# GPU ワーカー（CUDA）と、最新のイメージへの自動更新（設計）

- 状態: 採用（2026-12-15）。1・3・5.2 章を feat/cuda-12-9 で実装、2・5.1・5.3 章は home-manifests
- 対象: 3d-scanner（Dockerfile、Image ワークフロー、chart、パイプライン）、home-manifests（`argocd-apps/3d-scanner.yaml`、`apps/argocd/image-updater.yaml`、`argocd-apps/nvidia-device-plugin.yaml`）
- 関連: Proxmox と VM の側は mamela-proxmox の `docs/design/vm-hardware.md`

## 今の状態（2026-12-15 に本番で確かめた）

| 層 | 状態 |
|---|---|
| GPU | GTX 1060 6GB を k3s-worker-1（VM 211、monaka）にパススルー済み。ドライバー 580.196.07 |
| k8s | nvidia-device-plugin 0.19.1 が `nvidia.com/gpu: 1` を公開。RuntimeClass `nvidia` は k3s が作ったもの |
| ノードのラベル | `nvidia.com/gpu.present=true` は `kubectl label` で手で付けたもの（宣言にない） |
| CUDA イメージ | **未公開**。Image ワークフローの worker-cuda が 2 回失敗（12/8、12/14）。ghcr に `3d-scanner-worker-cuda` がない |
| worker の Pod | CPU 版 `3d-scanner-worker:sha-b2d70e3`。GPU を要求せず、RuntimeClass もない。`colmap version` は without GPU support、`SPLAT_FORCE_CPU=true`。GPU の使用率は 0% |
| Image Updater | web・api・worker は最新に追従している（worker は sha-b2d70e3）。worker-cuda は追っていない |

失敗の原因（12/14）: COLMAP のリンクで `libceres.so: undefined reference to __cxa_call_terminate@CXXABI_1.3.15`。

- nvcc のホストコンパイラに GCC 13 を使っている（Debian 13 の CUDA 12.4 は GCC 14 に対応していない）。
- そのため、リンクで GCC 13 の libstdc++ が先に見つかる。一方、Debian の libceres・OpenCV は GCC 14 でビルドされている。
- b2d70e3 はこの対処（`LDFLAGS`）を OpenSplat にだけ入れた。その手前の COLMAP で止まっている。

## 目標

1. CUDA 版の worker が CI で作られ、main の最新が本番に自動で出る（今の 3 イメージと同じ流れ）。
2. GPU を使う段では実際に GPU が使われ、それを本番で確かめられる。黙って CPU に落ちない。
3. GPU を外すときは、値 1 つで CPU 版に戻せる。
4. ドライバーと CUDA の組み合わせが、GTX 1060（Pascal、sm_61）で壊れない版に留まる。

## 1. CUDA イメージを作れるようにする（3d-scanner）

決定: **CUDA 12.9.2 を、NVIDIA の redist（部品ごとの tar）から入れ、OS 標準の GCC 14 でビルドする。**

- 12.8 以降は GCC 14 に対応している。nvcc のためだけの GCC 13 が要らなくなり、Debian の Ceres・OpenCV（GCC 14）と
  libstdc++ が食い違う問題が根本から消える（`LDFLAGS` で探す順を変える回避は要らない）。
- CUDA は **12.x に留める**。CUDA 13 は Pascal（sm_61）を外した。12.9 は 12.x の最後の系列。
- apt を使わない理由:
  - NVIDIA の Debian 13 用リポジトリには 13.x しかない。
  - Debian 12 用のリポジトリは、鍵の署名（SHA1）を Debian 13 の apt（sqv）が拒否する（2026-12-15 に確かめた）。
- redist は版ごとの `redistrib_<版>.json` に各部品の sha256 がある。json の sha256 を Dockerfile に固定し、
  json の sha256 で部品を確かめる（`deploy/docker/install-cuda.sh`）。
- **glibc 2.41（Debian 13）との食い違い:** glibc 2.41 は `sinpi`・`cospi`（と f 版）を `noexcept` で宣言する。
  CUDA 12.9 の `crt/math_functions.h` の宣言には `noexcept` がなく、nvcc が止まる（CUDA 13 で直った）。
  - 4 つの宣言に `noexcept (true)` を足す。宣言は C++ で nvcc のときだけ読まれる範囲にある。
  - 4 か所でなければビルドを止める。手元（amd64 の Debian 13、GCC 14.2）で、この書き換えのあと sm_61 の .cu が通ることを確かめた。
- 実行用イメージには、実行ファイルが読み込む CUDA のライブラリだけを写す（`/opt/cuda/lib`）。Toolkit を丸ごと入れると数 GB 増える。
- OpenMVS も CUDA 版では `-DOpenMVS_USE_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=61` でビルドする。
  - 指定しないと OpenMVS は `native`（ビルド機の GPU）を選ぶので、61 を明示する。
- libtorch は 2.6.0+cu124 のまま（sm_60/61 を含むことをビルドで確かめている）。nvcc 12.9 で作った OpenSplat のカーネルとは、
  CUDA 12 の範囲で互換。
- 直すときは PR で回す。Image ワークフローは `deploy/docker/**` の PR でもビルドする（push はしない）。

## 2. 本番で GPU を使う（chart と home-manifests）

chart（0.3.0）にはもう `gpu.enabled`・`gpu.runtimeClassName`・`gpu.image`・`colmapUseGPU`・`splatForceCPU` がある。home-manifests の `argocd-apps/3d-scanner.yaml` に、次を足す。

```yaml
gpu:
  enabled: true
  runtimeClassName: nvidia
  image:
    repository: ghcr.io/ieyoukan/3d-scanner-worker-cuda
    tag: sha-xxxxxxx          # 初期値。以後は Image Updater（5 章）
config:
  pipeline:
    colmapUseGPU: true
    splatForceCPU: false
```

- **CPU 版と CUDA 版の両方を追い続ける。** chart は `gpu.enabled` で `worker.image` と `gpu.image` を切り替える。両方を最新に保っておけば、GPU を外すときは `gpu.enabled: false` の 1 行で済む。
- **置き換えの方式は今の `Recreate` のまま。** GPU は 1 枚なので、RollingUpdate だと新しい Pod が GPU を待って Pending のまま止まる。
- **載せるノード:** `nvidia.com/gpu` を要求すれば、スケジューラーが worker-1 に載せる。api は podAffinity で付いてくる。
- **ドキュメントのずれも直す:**
  - コメント「クラスタに GPU は無いので CPU で学習する」（`argocd-apps/3d-scanner.yaml`）
  - コメント「use_gpu 0: GPU 版 SIFT は OpenGL の画面を必要とする」（`pipeline.go`。CUDA 版の COLMAP には当たらない）

### k8s の層で宣言にないもの

- `nvidia.com/gpu.present=true` は手で付けたラベルなので、作り直したノードには付かない。
  - device plugin の chart の `gfd.enabled` と `nfd.enabled` で、GPU Feature Discovery に付けさせる。
  - そのうえで、device plugin の `nodeSelector` を hostname からこのラベルに変える。GPU を別のノードに足しても、宣言を変えずに済む。
- NFD はすべてのノードに DaemonSet を置く。軽いが、control-plane（2 コア）にも載る。嫌なら worker だけに絞る。

## 3. 使えていることを確かめられるようにする

実装した: 起動時の自己診断（`reconstruction.CheckGPU`）と、`/api/config` の `pipeline.gpu`（GPU の名前だけ。
ドライバーの版は認証なしの API に出さず、起動時のログに出す）、3DGS の結果に書く装置を OpenSplat の出力から読むこと。
段ごとの証跡と dcgm-exporter は、比較（4 章）のあとで要るか決める。


今回「GPU は見えているが使われていない」ことは、Pod に入って `colmap version` と `nvidia-smi` を見るまで分からなかった。これをアプリが言うようにする。

- **起動時の自己診断（worker）:**
  - `COLMAP_USE_GPU=true` なのに `colmap version` に `with CUDA` がない、CUDA 版のイメージで `nvidia-smi` が GPU を報告しない、
    のどちらかなら、プロセスを終了する（Pod は CrashLoopBackOff になり、ログに理由が出る）。黙って CPU で動かさない。
  - OpenSplat は CUDA を使えないと「Using CPU」と出して CPU で学習を続ける。そこで、`SPLAT_FORCE_CPU=false` なのに
    CPU 版のイメージ（イメージが持つ `WORKER_VARIANT=cpu`）なら起動を止める。学習の結果に書く装置も、設定ではなく
    OpenSplat の出力（`Using CUDA` など）から読む。
  - イメージの種類が分からない（コンテナの外）ときは NVIDIA を前提にしない（HIP 版の COLMAP、Metal 版の OpenSplat）。
- **処理の証跡（PR #30 の reconstruction-evidence に足す）:** 段ごとに「CPU / CUDA（装置名）」と所要時間を記録し、処理状況の画面で出す。
- **観測:** 起動時に `nvidia-smi --query-gpu=name,driver_version,memory.total` の結果をログに残す。
  - Grafana があるので、dcgm-exporter で GPU の使用率とメモリを見られるようにする（任意。Pascal は DCGM の対応が限られるので、`nvidia-smi` のログで足りるかもしれない）。

## 4. 最適化（段ごとに、GPU で速くなるか）

| 段 | 今（CPU） | CUDA 版で | 備考 |
|---|---|---|---|
| SIFT の特徴抽出 | CPU | GPU（`FeatureExtraction.use_gpu`） | 復元の時間の大半は CPU の SIFT の照合だった（36 枚で 160/196 秒） |
| SIFT の照合 | CPU | GPU（`FeatureMatching.use_gpu`） | 同上。いちばん効くと見込む |
| SfM（mapper・BA） | CPU | CPU のまま | Debian の Ceres は CUDA なし。ここは速くならない |
| 密な復元（OpenMVS） | CPU | GPU（1 章で `OpenMVS_USE_CUDA=ON`） | 31 枚で 115 秒だった |
| 3DGS（OpenSplat） | CPU（1 反復 1 秒、1000 反復） | GPU | 反復を増やせる。6GB に収まる `splatDownscale` を測って決める |
| VPS・撮りながら作る（pycolmap） | CPU | **CPU のまま** | PyPI の pycolmap は CPU 版。GPU にするなら、同じ COLMAP の源から CUDA 付きで pycolmap を作る（今は 1.8〜4 秒なので後回し） |

- **`meshMode: auto` は OpenMVS を優先する（実装した）。** 以前の auto は「COLMAP が CUDA 対応なら COLMAP の密な復元」を選んだ。
  そのままだと、イメージを CUDA 版に替えただけで、テクスチャつきの OpenMVS から COLMAP の Poisson メッシュに変わってしまう。
  OpenMVS も GPU を使うようになったので、作り方は変えずに速くする。COLMAP の密な復元にするなら `meshMode: dense`。
- 決め方: 本番の PVC にある既存のスキャン（36 枚・60 枚）を CPU 版と CUDA 版で同じ設定で流し、段ごとの時間と、登録された枚数・点の数・再投影誤差を比べる。結果を README の CPU/CUDA の表に書く。
- GPU にしたあとに変える候補:
  - `SPLAT_YIELD=false`（GPU なら並行してよい）、`splatIterations` を増やす。
  - SIFT が GPU に移れば CPU が空くので、`numThreads` は 4 のままでよい。
  - `SPLAT_AUTO` は「やりたい時だけ手動」というユーザーの指示があるので、変えない。
- `resources.limits.memory: 6Gi` は、CUDA の文脈と libtorch でホスト側のメモリも増える。比較のときに Pod のメモリを見て決める。

## 5. Image Updater で最新に追従する

### 5.1 worker-cuda を追う

`apps/argocd/image-updater.yaml` の 3d-scanner に、エイリアスを 1 つ足す。

```yaml
        - alias: worker-cuda
          imageName: ghcr.io/ieyoukan/3d-scanner-worker-cuda
          commonUpdateSettings:
            updateStrategy: newest-build
            allowTags: regexp:^sha-[0-9a-f]+$
          manifestTargets:
            helm:
              name: gpu.image.repository
              tag: gpu.image.tag
```

### 5.2 失敗したイメージを、次の push で作り直す（CI）

今の「変わったか」は `github.event.before..github.sha` の差分で決めている。このため、**1 度失敗したイメージは、そのイメージに関わるファイルがまた変わるまで作られない。**

例: Dockerfile を直したコミットで worker-cuda が失敗した。次のコミットは web だけなので、worker-cuda は古いまま（または、ないまま）残る。cancel-in-progress の事故（2026-11-29）と同じ形である。

直し方: 比べる起点を「そのイメージの公開済みの最新が作られたコミット」にする。

1. `docker buildx imagetools inspect ghcr.io/…-<role>:latest` で、ラベル `org.opencontainers.image.revision` を読む。metadata-action がもう付けている。
2. イメージがない（ghcr は無い package にも 403 を返すので、403・denied も含む）、または revision を取得できないなら、ビルドする。
   浅い clone にその revision が無ければ、そのコミットだけを取りに行く。ghcr の一時的な失敗は 3 回やり直し、だめならそのイメージは
   作らずにステップを失敗にする（作り直すとタグが新しくなり、worker が入れ替わって処理中のジョブが止まるため。次の push で追いつく）。
3. あれば `git diff <revision>..HEAD` を `paths` と照らす。

こうすると、失敗や取り消しがあっても、次の main への push で必ず追いつく。Image Updater は、その新しい `sha-` を拾う。

### 5.2a worker-cuda のビルドキャッシュは ghcr に置く

PR #32 の最初のビルドで、worker-cuda のキャッシュ（`type=gha,mode=max`）が約 12GB になり、リポジトリの Actions の
キャッシュの上限（10GB）を超えて main の web・api・worker のキャッシュを追い出した。書き出しにも約 33 分かかった。

- worker-cuda は ghcr の `3d-scanner-worker-cuda:buildcache` に置き、main だけが書く（PR は読むだけ）。
- 使っていない CUDA の部品（cuBLAS・cuFFT・cuSPARSE・cuSOLVER・nvJitLink。libtorch が自分の写しを同梱している）を入れない。
- worker-libs の段は libtorch を COPY せず bind で読む（同じ libtorch の 3 つ目の写しを作らない）。

### 5.3 Application の中の書き戻しを掃除する

- `writeBackConfig.method: argocd` は、タグを動いている Application の `helm.parameters` にだけ書く（git には残らない）。
- 今の 3d-scanner には、1 イメージの時代の `image.repository` / `image.tag`（sha-6a1c659）が残っている。使われていないので消す。
- git の `valuesObject` の初期タグは sha-979b656（11 月）のまま。Application を作り直すと、そこまで戻る（DB のマイグレーションは新しいので壊れうる）。
  - 当面は、この変更のときに初期タグを今の版に上げる。
  - 恒久には git への書き戻しにする。ただし Application の源は 3d-scanner の repo なので、書き戻し先を home-manifests にするには multi-source にして values を home-manifests に置く必要がある。これは別に決める。

## 6. 進め方

| 順 | どこで | 何を | 確かめること |
|---|---|---|---|
| 1 | 3d-scanner PR | 1 章（LDFLAGS、OpenMVS の CUDA） | PR の Image ワークフローで worker-cuda が通る |
| 2 | 3d-scanner PR | 5.2（起点を公開済みの revision に） | web だけの push で worker-cuda が作られるか（未公開なので作られるはず） |
| 3 | 3d-scanner PR | 3 章（自己診断と証跡）、`pipeline.go` のコメント | 手元（CPU 版）で、GPU を要求しないときは今までどおり動く |
| 4 | home-manifests | 2 章、5.1、5.3、device plugin の GFD/NFD | Pod が CUDA 版で起動し、`nvidia-smi` に worker のプロセスが出る |
| 5 | 本番 | 4 章の比較 | 段ごとの時間と品質。README の表を実測で埋める |

2 と 3 は 1 と同じ PR にしてもよい。4 は、1 のイメージが ghcr に出てからにする（`gpu.image.tag` は必須で、ないと描画が止まる）。

## 決めていないこと

- 3DGS の反復数と縮小率（6GB で測ってから）。
- pycolmap を CUDA 付きで作るか（VPS・撮りながら作るは今でも数秒）。
- Image Updater の書き戻しを git にするか（multi-source にするか）。
