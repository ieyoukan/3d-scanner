# 3D Scanner — MVP 設計書（実装反映版）

> 初版: 2026-11-16（実装前の設計） / 改訂: 2026-11-16（実装と実機検証の結果を反映）
>
> 対象: アプリ本体 `ieyoukan/3d-scanner` と、GitOps リポジトリ `ieyoukan/home-manifests`
>
> 目的: **スマホのブラウザで撮影 → Go サーバーへ送信 → SfM → メッシュ／3DGS → ブラウザで 3D 閲覧**。学習しやすさを最優先する。

この文書は「いまのコードがどうなっているか」を説明する。実装前の設計から変えた点は
[§11 初版からの変更点](#11-初版からの変更点) にまとめた。

## 1. 目標と範囲

### MVP で実装したもの

- Vite + React + TypeScript のスマホ向け Web アプリ（撮影・写真選択・確認・送信・処理状況・3D 閲覧）。
- Go の HTTP API と非同期ジョブ（1 プロセスに API・ワーカー・掃除係）。
- COLMAP による SfM、メッシュ化、テクスチャ生成。gltfpack による GLB 化。
- OpenSplat による 3D Gaussian Splatting。SplatTransform による SOG 化。
- PostgreSQL でジョブの状態を管理し、写真と成果物は PVC に保存。保存期限で自動削除。
- アクセス制限はアプリに持たせず、前段の Cloudflare Access に任せる（同一オリジン確認だけ行う）。
- ギャラリー（完成したものを保存）と、続きを撮る（VPS による位置合わせと、撮り足した写真での作り直し）。
- 3DGS の後回し（メッシュで完成にし、3DGS は別の待ち行列で学習。新しいスキャンに順番を譲る）。
- 撮影の補助: 自動撮影、静止画での撮影、写真の焦点距離（EXIF）を位置推定の初期値に使う。
- 動画で撮る・動画を選ぶ: 1 周撮りながら（または撮ってある動画から）、ブラウザで写真を選んで送る（サーバーの処理は写真と同じ）。
- Dockerfile、docker compose、Helm chart、GitHub Actions。

### MVP で実装していないもの

- アカウント、共同編集。
- AR 表示（WebXR / ARCore）、撮影中のリアルタイム追跡（Visual SLAM）。位置合わせは写真 1 枚ずつ、サーバーで行う。
- 自動撮影のガイド、深度センサー、3DGS の編集、Unity / VRChat への直接公開。
- 分散ジョブキュー、複数ノードでの並列処理、分割アップロード。

「履歴を保存しない」と「データを保存しない」は別。ジョブの状態は DB に、写真と成果物は PVC に置く。
完成したもの（succeeded / partial）はギャラリーに保存し（`scans.saved`）、利用者が削除するまで残す。
このとき中間ファイル（`dense/`）だけは消す。失敗・中止したものは保存期間（既定 24 時間）を過ぎたら削除する。

## 2. 技術スタック

| 役割 | 採用技術 | 版（検証時） |
| --- | --- | --- |
| フロント | Vite + React + TypeScript | Vite 8 / React 19 / TypeScript 7 |
| スタイル | Tailwind CSS v4（設定ファイル無し、`@theme` で色を定義） | 4.3 |
| 撮影 | `getUserMedia`、だめなら `<input type="file" multiple>` | – |
| メッシュ表示 | three.js（GLTFLoader / OrbitControls / PLYLoader） | 0.187 |
| 3DGS 表示 | PlayCanvas エンジンの gsplat コンポーネント＋同梱の CameraControls | 2.24 |
| API / ジョブ | Go 標準ライブラリ（`net/http`、`database/sql`）＋ pgx | Go 1.27 |
| DB | PostgreSQL | 17 |
| SfM / メッシュ / テクスチャ | COLMAP（CPU 専用ビルド） | 4.2.1 |
| 3DGS | OpenSplat（CPU 専用ビルド、libtorch 2.13） | 1.2.2 |
| メッシュ変換 | gltfpack（meshoptimizer） | 1.3 |
| Splat 変換 | `@playcanvas/splat-transform` | 3.11.2 |
| 配備 | Docker、Helm、Argo CD | – |
| 永続化 | Proxmox CSI（StorageClass `proxmox-data`） | – |

### 環境の制約（実機で確認したこと）

- **配備先のクラスタに GPU は無い。** `kubectl get nodes` で GPU の拡張リソースが 0 であることを確認した
  （amd64 の 4 ノード。ワーカーは 5 CPU / 16 GB）。
- **COLMAP の密な復元（`patch_match_stereo`）は CUDA（または AMD HIP）が必須。** 公式 FAQ にも
  「CUDA 対応 GPU が無ければ dense 再構成以外のすべてが使える」とある。
- **OpenSplat の GPU 実行は CUDA / ROCm / Metal のみ。** Intel の内蔵 GPU は対象外。
- そのため既定のイメージは CPU 専用で、メッシュは「疎な点群からの簡易メッシュ」、
  3DGS は CPU 学習になる（[§6](#6-復元パイプライン)）。

## 3. アーキテクチャ

```text
[スマホ / PC のブラウザ]
  React: 撮影・写真の確認・送信・処理状況・3D 表示
        |
        v HTTPS（Cloudflare Tunnel。1 リクエスト 100MB まで）
[Ingress]  /api → api、それ以外 → web
   |                         |
   v                         v
[web]  nginx（静的ファイル）  [api]  Go（ROLE=api、distroless）
                               受付、状態の問い合わせ、成果物の配信
                                     |  中止・削除・3DGS・位置合わせは内部用 HTTP（:8081）で頼む
                                     v
                             [worker]  Go（ROLE=worker）＋ COLMAP・OpenMVS・OpenSplat 等。replicas=1
                               ├─ ワーカー   待ち行列から 1 件ずつ取り出して外部 CLI を実行
                               ├─ 3DGS      別の待ち行列（あとで作る）
                               ├─ 位置合わせ  COLMAP で写真 1 枚を地図に合わせる
                               └─ 掃除係     保存期限の過ぎたスキャンを削除
        |                      |
        v                      v
  [PostgreSQL]           [/data: PVC（ReadWriteOnce）。api と worker が共有（同じノードに載せる）]
   ジョブの状態            写真・中間ファイル・成果物・ログ
                               |
                               v
                         COLMAP SfM
                   カメラの位置と向き ＋ 疎な点群
                        /              \
                       v                v
              メッシュ分岐            3DGS 分岐
        (GPU あり) MVS → Poisson      OpenSplat の学習
        (GPU なし) OpenMVS               |
          （密な点群 → メッシュ →       |
            テクスチャ → gltfpack）      |
        (どちらも無し) Delaunay（疎）      |
               mesh_texturer              v
               PLY → OBJ（Go）         splat.ply
               gltfpack                splat-transform
                       |                  |
                       v                  v
                   mesh.glb           scene.sog
```

1 つの Go バイナリを、役割（`ROLE`）ごとに別の Pod で動かす。以前は 1 Pod・1 プロセス（API とワーカーと Web の配信）に
まとめていたが、画面を少し直してデプロイするだけで処理中の 3D 生成が止まり、数十秒つながらなくなった。分けたので、
web と api は止めずに入れ替わり（RollingUpdate）、worker は worker を直したときだけ入れ替わる（CI が中身の変わった
イメージだけを公開する）。

- api と worker は同じ作業領域（PVC、`ReadWriteOnce`）を使うので、同じノードに載せる（podAffinity）。
  写真は api が受け取って PVC に書き、worker が読む。成果物は worker が書き、api が配る。
- api から worker への頼みごとは 4 つだけ（`server/internal/workerapi`）: 起こす（待ち行列に入れた直後。届かなくても
  worker は 5 秒ごとに待ち行列を見る）、3DGS の予約、中止・削除（処理中なら外部プロセスを止める）、位置合わせ
  （写真は PVC の一時ディレクトリに置き、その場所を渡す）。エラーは状態コードで返し、api 側で元のエラーに戻すので、
  ハンドラは 1 プロセスで動かすとき（`ROLE=all`）と同じ書き方のまま。worker に届かないときは画面に 503 で伝える。
- `/api/config` の「このサーバーで何が出来るか」は worker に問い合わせる（1 分控える）。届かなければ設定から分かる値。
- ジョブは 1 件ずつ実行する（SfM も OpenMVS も 3DGS も全コアとメモリを使うため）。

## 4. 画面

| URL | 内容 |
| --- | --- |
| `/` | 撮影（動画から作る・カメラ映像・シャッター・写真追加）と確認（サムネイル・個別削除・ぼけの指摘・送信） |
| `/scans/:id` | 処理状況。4 段階（SfM / MVS・メッシュ / 3DGS / 完成）の状態・説明・所要時間・ログ |
| `/scans/:id/view` | 3D ビューア。メッシュ / 3DGS / 点群のタブ、視点リセット、ダウンロード |
| `/gallery` | 保存した 3D データの一覧 |
| `/scans/:id/resume` | 続きを撮る。撮影画面に位置合わせ（VPS）の状況と小さな地図を重ね、確認画面に大きな地図を出す |

設計上の決まり:

- **カメラは必須にしない。** HTTP 接続、権限の拒否、カメラ無しのどれでも、理由を説明して
  写真選択に切り替える。
- **進捗率を作らない。** 表示するのは、サーバーが返した状態と実測の所要時間だけ。
  例外は 3DGS の学習で、OpenSplat 自身が出力する反復回数（`Step N`）を読んで表示する。
- **失敗を隠さない。** 出来なかった出力のタブは消さず、理由つきで無効にして残す。
- **向きを揃える。** SfM の座標系は向きも原点も任意なので、サーバーが `scene.json`
  （上方向・中心・カメラ位置）を作り、3 つのビューアが同じ回転と平行移動を使う。
  中心は全カメラの視線が最も集まる点（最小二乗）。1 周撮影では被写体の位置になる。視線がほぼ平行
  （壁に沿って歩いた等）なら疎な点群の中央値に戻す。点の中央値だけだと、模様が多く点の多い床や背景に
  引っ張られる（1 周の動画 3 本で、カメラまでの距離の 0.22〜0.95 倍ずれ、床を見下ろす向きで開いていた）。
  初期のカメラは 1 枚目の撮影位置そのもの（極端に近い・遠いときだけ距離を収める）。

### 動画で撮る（その場で）

撮影画面の「動画」で録画ボタンを押すと、カメラの `<video>` に `requestVideoFrameCallback`（無ければ
`requestAnimationFrame`）で毎コマのくっきり度を測り、1/3 秒ごとの区間で一番くっきりしたコマを写真にしていく
（`web/src/capture/liveVideo.ts`）。録画（MediaRecorder）はしない。動画として圧縮する前の映像から取れて、
停止した時点で写真がそろう。区間の候補を控えて JPEG にする部分（`FrameCollector`）と選び方（`BestPerWindow`）は、
動画ファイルから選ぶ処理と共通。

- 写真が追加できる残りの枚数に達したら、隣り合う 2 枚のくっきりした方を残して約半分にし、以後の区間を倍の長さにする
  （80 枚なら 26.7 秒で 40 枚に、以後 1 秒に 1.5 枚）。何秒撮っても上限に収まり、1 周にまんべんなく残る。
- 撮っている間は Screen Wake Lock で画面を消さない。カメラが止まったら（画面を裏に回した等）、そこまでの分で終える。
- くっきり度は、`createImageBitmap(video, { resizeWidth, resizeHeight })` で GPU に縮めてもらってから測る。
  読み出し用の canvas にフル解像度の映像を直接描くと、毎コマ映像全体を GPU から読み出して縮めることになり、
  1080×1920 の再生中に 1 コマ平均 7.6ms かかった（GPU で縮めると 3.1ms。Mac の Chrome）。区間ごとに選ばれるコマは
  どちらの方法でも同じだった（12 区間中 12）。測っている最中に次のコマが来たら、そのコマは飛ばす
  （遅い端末では自動的に測る枚数が減り、画面がカクつかない）。

### AR で撮る（Android の Chrome）

`web/src/capture/arSession.ts`。WebXR の `immersive-ar` で、カメラの位置と向きをスマホの AR（ARCore）に追ってもらい、
どの方向から撮れたかを対象のまわりのドームに重ねる。サーバーは使わない（位置合わせ（VPS）は 1 回 50〜60 秒かかり、
映像に重ねる表示には使えない）。

- 必須の機能: `local`・`hit-test`・`camera-access`（AR 中のカメラ画像）・`dom-overlay`（録画ボタンなどの画面）。
  どれかが無ければ始めずに「この端末では AR で撮れません」と出す。AR の本体（three.js を含む）は、AR が使える端末でだけ先に読み込む
  （ボタンを押してから読み込むと、操作の直後と認められず AR を始められないことがある）。
- 中心: 照準をタップした所。照準は hit test で面と特徴点（`entityTypes: ['plane', 'point']`。特徴点に対応しない端末は面だけ）に
  当てる。白い机や柄の無い床では面が見つからないことが多いので、端末の位置が分かってから 1.5 秒何にも当たらなければ、
  前方の空中（前に当たった距離（0.3〜1.5m）、無ければ 0.6m 先）に、こちらを向いた薄い輪を出してタップで置けるようにする。
  ドームの半径は、対象までの水平の距離の 4 割（0.12〜1.0m）。
- 中心の寄せ直し: 撮影中はカメラの位置と視線を 0.1 秒ごとに控え、0.5 秒ごとに視線の集まる点（`convergePoint`。
  Σ(I−ddᵀ)x = Σ(I−ddᵀ)c の最小二乗。外れた視線を除いて解き直す）を求め、中心をその 35% ずつ寄せる。視線の広がりが
  det(A/n) < 0.05（約 27° 回るまで）の間や、点が 8 割以上のカメラの前に無いときは寄せない。面に置いたときは高さは変えず、
  空中に置いたときは高さも寄せる。中心が動いたら、控えたカメラの位置と視線から撮れた方向を数え直し、ドームの大きさも合わせる。
- タイル（`coverage.ts`）: 横 12（仰角 -15〜30°）、上 6（30〜65°）、真上 1。カメラが中心を向いて（ずれ 40° 以内）
  撮っているとき、カメラのいる方向のタイルを撮れたことにする。次に撮るタイルは、横 → 上 → 真上の順に、方位の近いもの。
  左右は「右へ少し動いたら方位角が増えるか」を計算して決める。
- 写真: three.js が毎フレーム渡すカメラ画像（ExternalTexture）を、上下を反転して描画先に描いてから読む。くっきり度は長辺 480px で
  同期で読み、区間で一番のコマはフル解像度の描画先に控えて、区間が確定したら非同期（PBO）で読み出す。選び方は「動画で撮る」と同じ。
- 画面（`ArHud.tsx`）は文字を最小限にする: 真上から見たドームの小さな図（自分の方向が下）、左右・上の矢印、録画ボタン、
  対象を向いていないときの照準。文字は中心を置くときの「ゆっくり動かす」（端末を左右に揺らす絵と一緒）「対象に合わせてタップ」だけ。

- 写真ごとに、撮った瞬間のカメラの位置と向き（`arPose`: AR の回の印・位置・四元数）をメタデータで送る（下の「実際の大きさ」）。
- 照準は `arPlacement.ts`。

### 続きを撮るの AR

`startAr` に `reference`（`scene.json`・前回のメッシュの URL・位置合わせの関数）を渡すと、`placing` の代わりに
`locating` から始める（`web/src/capture/arSession.ts`、計算は `web/src/resume/arAlign.ts`）。

1. カメラ画像（AR の camera-access）を JPEG にして `POST /api/scans/:id/localize` に送る。撮った瞬間の AR の位置 a・レンズの向き h を控える。
   位置が分からなければ 1.5 秒後、エラー（処理中の 429 など）なら 4 秒後にもう一度。
2. 分かったら、地図での位置 c・向き g と組にし、`AR = s·R·地図 + t` を解く。
   - R: 地図の `up` を +y に合わせ（傾き）、鉛直軸のまわりに g と h の水平の向きをそろえる（方位、複数あれば円周上の平均）。
     レンズの向きと真上しか使わないので、写真の上下（光軸まわりのねじれ）に左右されない。ほぼ真下を向いたものは方位に使わない。
   - s: `metersPerUnit` があればそれ（1 回で重なる）。無ければ、AR で 30cm 以上離れた 2 か所以上の位置合わせから最小二乗で求める
     （それまでは「横へ 30cm ほど動く」と出し、前に合わせた所から 30cm 離れたら次を送る）。
   - t: a の平均 − s·R·c の平均。
3. 重なったら、ドームの中心を `center` に置き（半径は前回のカメラまでの水平距離の中央値の 4 割）、前回のカメラのいる方向の
   タイルを撮れたことにし、前回のメッシュ（GLB）を半透明（不透明度 0.55）で重ねて `ready` にする。中心の寄せ直しはしない。

### AR で実物に重ねる（Android の Chrome）

`web/src/viewer/arView.ts`。ビューアのメッシュのタブに「AR で実物に重ねる」を出す（AR が使える端末で、位置合わせ用の地図が
残っているスキャンだけ）。撮った場所で、出来上がったメッシュを実物に重ねて見比べる。`immersive-ar` は `local`・
`camera-access`・`dom-overlay` を頼む。

1. 「重ねる」を押すと、その瞬間のカメラ画像（長辺 1600px）と AR のカメラの向きを控え、画像を
   `POST /api/scans/:id/localize` に送る。照合中は、経過秒数と目安（前回かかった秒数。端末に覚える）の輪を出す。
   使うのは押した瞬間の写真と向きなので、待つ間はその場に居れば向きを変えてよい（画面にもそう出す）。
2. 位置合わせは、地図でのカメラの位置・レンズの向き・画像の下方向・画角（焦点距離と主点）を返す。
3. `resume/arAlign.ts` の `snapshotPose` で、写真を撮った瞬間のカメラの向きどうし（地図と AR）をそろえ、
   カメラの位置どうしを重ねる。その瞬間のカメラから見た地図は、写真とぴったり重なる。
4. 以後は AR の向きだけで追い、AR の位置の変化は打ち消す（メッシュを毎フレーム AR のカメラの位置に置く）。その場で
   見回す分には合ったまま。歩いて場所を変えたら「重ね直す」。右上のボタンで透かして実物と見比べる。
5. 重なっている間も、裏で照合を繰り返して合わせ直す（下）。
6. 押したときに見つからなければ、理由とやり直し方（撮ったときと同じ所から、撮ったものが大きく写るように）を出す。
   押したときの照合は勝手には繰り返さない（「処理中」で断られたときだけ、2.5 秒おきに送り直す）。

追い方は 2 つから選ぶ（AR の画面の上で切り替える。選んだ方を端末に覚える。切り替えたら重ね直す）:

- 照合で追う（既定）: 上の 4〜6 の通り。AR の向きだけを使い、裏で照合を繰り返す。AR の位置が狂う端末・場所でも重なる。
- AR で追う（照合 1 回）: 押したときに 1 回だけ照合し、以後は AR の位置と向きでそのまま追う。押したときの AR の
  カメラの位置に地図でのカメラの位置を置き、アンカーで現実に貼り付ける（AR が位置の推定を直した分だけ動かす）。
  大きさは、撮ったときの記録（`metersPerUnit`）があればそれ。無ければ、押した瞬間に画面の中央と上下左右 8° の
  5 本の光線を面や特徴点に当て（hit test）、同じ光線を地図でのカメラからメッシュに当てた距離との比の中央値にする。
  どちらにも当たらなければ重ねられない（床や机、撮ったものの表面を中央に写してもう一度）。AR の位置が正しければ
  歩き回っても重なったまま。正しいかは「AR の検証」（`/ar-check`）で確かめる。

どちらも、送る写真の画角を AR の投影行列から求めて付ける（`intrinsicsFromProjection`。fx = P0·W/2、
cx = (1 − P8)·W/2、fy = P5·H/2、cy = (1 + P9)·H/2）。歪みは入っていないので、サーバーの常駐版は地図のカメラ
（同じ寸法なら）→ 渡された画角 → 焦点距離の推定の順に解き、後の候補は一致が 5% 以上多いときだけ採る。

合わせ直し: AR の向き（ジャイロ）も少しずつずれる（実機で、重ねた直後は合っていたのが、じわじわずれていった）。そこで
重なった後は、前の照合が返るたびに次の写真を送り、見つかったら新しい重ね方へ 0.6 秒かけて寄せる（回転は球面補間、
地図でのカメラの位置は直線補間。カメラの位置を中心に回るので、その場で首を振ったように見える）。送るときは
「前回分かった地図でのカメラの位置」と「いまの AR の向きを地図に直したレンズの向き」（`mapForward`）を手がかりに付け、
サーバーはその近くの地図の写真 6 枚とだけ照合する（下の「位置合わせ（VPS）」）。手がかり付きで続けて見つからなければ、
3 回に 1 回は手がかり無しにする。回転が 20° より大きく変わる結果は取り違えとみなして使わない。端末を 40°/秒より速く
回している間は、写真がぶれるので送らない。2 回続けて合わせ直せなければ、画面の下に「合わせ直せていません。撮ったものに
向けてください」と出す。「重ね直す」を押すと裏の照合を止め、押した瞬間の写真で地図全体から探し直す。

なぜ AR の位置（移動）を使わないのか: 本番の記録で、AR で撮った 40 秒のスキャンの AR の位置は、範囲 18m 以上、
隣の写真との距離の中央値 0.81m、最大で秒速 12.7m と、歩いた動きではありえない値だった（写真から求めた位置とは中央値で
5.7m ずれた）。一方、向き（回転）は写真から求めた向きと中央値 1.5° で合っていた。机に置く見方は、この位置の狂いで
「置いた瞬間どこかへ逃げていく」うえ、大きさも合わなかったので、なくした。

確かめたこと: 本番のスキャン（部屋、66 枚）の写真 1 枚について、写真から求めたカメラの位置・向き・画角でメッシュを描くと、
写真とずれずに重なった（毛布の柄・本の縁・床の境目）。同じ写真を本番の位置合わせに送ると、464 点が一致して位置が分かった（45 秒）。

物を囲んで撮ったスキャンは、撮ったカメラの輪の内側だけを残す（`arModel.ts` の `cropMesh`。中心から「撮ったカメラまでの
距離（中央値）× 0.6」より外に頂点がある三角形を消す）。簡易メッシュは背景の壁や床まで面でつなぐので、そのままだと
背景の膜が画面を覆う（1 周の動画 2 本で、頂点の 81%・9% がカメラより外にあった）。風景モードのスキャンは切り抜かない。

### AR の検証（`/ar-check`）

`web/src/archeck/`。AR（ARCore）が測るカメラの位置が、実際の動きと合っているかを、設定を変えながら確かめる画面。
撮り方の説明の最後から開ける。

きっかけ: AR で撮ったスキャン（113 枚、AR の回は 1 回）で記録された AR の位置は、高さが 1 枚目 1.4m → 21 枚目 7.1m →
最後 7.6m と上がり続け、1 枚目の時点で始めた所から 13.7m、21 枚目と 22 枚目の間で 17m 飛んでいた。撮影中のコードは
同じフレームの画像と位置を組にしていて、取り違えは見つからなかった。ARCore は対応端末なら数 cm の精度で動くので、
「ARCore が駄目」とは言えない。原因の候補は (1) 端末と場所、(2) このアプリの負荷（AR で撮るは 45ms ごとにカメラ画像を
GPU から同期で読み出す）、(3) まだ見つけていない不具合。

設定（`settings.ts`。端末に覚える）: 座標の基準（local・local-floor・unbounded）、カメラ画像（camera-access）、同期の
読み出しの間隔、写真の読み出し（JPEG まで）の間隔、深度（depth-sensing、cpu-optimized）、hit test、アンカー。
「AR だけ」「AR で見ると同じ」「AR で撮ると同じ」の 3 つのプリセットがある。

AR の間に出すもの（`arCheck.ts`）: フレーム数と詰まり、見失った回数と時間（`emulatedPosition`）、座標の基準のリセット
（`reset` イベント）、高さの変化と幅、道のり・速さの最大・1 フレームで 30cm 以上の飛び、始点からの水平・上下の距離、
画面の中央までの距離（hit test と深度）、読み出しにかかった時間、目印とアンカーの差。カメラの通った所を 40cm 下げた線と、
始点の柱、目印（白い箱は座標に置いたまま、琥珀色の枠はアンカー）を描く。

測り方: 床にメジャーで 1〜3m を測り、始めの印で「始点にする」、終わりの印で距離を選んで「ここまでを測る」。元の印に
戻って「戻った」でも測る。終わると記録（0.1 秒ごとの位置と向き・出来事・区間・まとめ）を `POST /api/ar-logs` に送る。

### 実際の大きさ（AR の位置との突き合わせ）

`server/internal/reconstruction/arpose.go`。受付時に、写真ごとのメタデータの `arPose` を `ar_poses.json` に残す
（続きの版は元の版の分も引き継ぐ。元の写真のカメラ位置は版をまたいで変わらない）。SfM の後で、AR の回ごとに
同じ写真の SfM のカメラ位置 c と AR のカメラ位置 a を並べ、`a ≈ s·R·c + t` を Horn の方法（相関行列から作る 4×4 対称行列の
最大固有ベクトルが回転の四元数）で解く。カメラの向きは使わない（カメラの軸の約束や写真の上下に左右されない）。

| 条件 | 値 |
| --- | --- |
| 枚数 | 5 枚以上 |
| 動いた範囲 | AR の位置の散らばりの 2 番目に広い方向の標準偏差が 5cm 以上（一直線やその場で回っただけを除く） |
| ずれ | 合わせた後の二乗平均が 3cm + 動いた範囲の 10% 以下 |

条件を満たす回のうち写真の多い回を使い、`scene.json` の `metersPerUnit = s`、`up = Rᵀ·(0,1,0)`（重力の向き）にする。

### 動画を選ぶ

ブラウザ側で動画を写真（`Frame`）に変えて、写真と同じ API で送る（`web/src/capture/video.ts`）。
サーバーは動画を扱わない（ffmpeg も要らない）。動画を送るより通信量も小さい（12 秒・36MB の動画が 37 枚・約 13MB）。

| 手順 | 内容 |
| --- | --- |
| 区間 | 動画の長さ × 3 個（追加できる残りの枚数まで）の同じ長さの区間に分ける |
| 読み方 | `<video>` を等倍で再生し、`requestVideoFrameCallback` で表示されたコマを 1 枚ずつ測る。無いブラウザでは区間ごとに 3 か所へシーク |
| 選び方 | 長辺 480px に縮めたコマのラプラシアン分散（くっきり度）が区間で最大のものを `createImageBitmap` で控え、区間が確定したら JPEG（品質 0.9、長辺 2048px まで）にする |
| 抜けの補充 | 描画が止まって 1 枚もコマが届かなかった区間は、再生後にその区間の中央へシークして 1 枚取る |
| ぼけの指摘 | 動画のコマは区間で最もくっきりしたものなので、確認画面の「ぼけ?」の比較から外す（模様の少ないコマが誤って出るため） |

決めた根拠（10〜13 秒・縦 1080×1920 の 1 周動画 3 本、ffmpeg で同じ選び方をして COLMAP で復元）:

| 1 秒あたり | 枚数 | 位置を推定 | 1 周の中の最大の抜け | 再投影誤差 |
| --- | --- | --- | --- | --- |
| 2 枚 | 20〜27 | 全部 | 29〜59° | 0.43〜0.50px |
| 3 枚 | 31〜40 | 全部 | 18〜32° | 0.41〜0.46px |
| 5 枚 | 51〜67 | 全部 | 11〜24° | 0.45〜0.47px |

一定間隔で選ぶより区間で最もくっきりしたコマを選ぶ方が、3D 点が 27〜33% 多く、誤差が約 1 割小さかった。
止まって撮る自動撮影は、歩きながらの撮り方（0.2 秒ごとに画面幅の 2.5〜8% 動く）ではほとんど撮れない。

配色は暗い無彩色に琥珀色の強調 1 色。写真と 3D モデルを主役にするため。

## 5. データモデルと API

### テーブル（`server/internal/store/migrations/0001_init.sql`）

| テーブル | 役割 |
| --- | --- |
| `scans` | スキャン 1 件。状態、期限、着手回数、エラー、撮影側の付加情報（JSONB） |
| `scan_frames` | 写真 1 枚ごと。寸法、ハッシュ、撮影時刻、カメラ情報（JSONB） |
| `scan_steps` | ステップ（sfm / mvs / mesh / splat / sog）ごとの状態と説明 |
| `scan_assets` | 検証を通った成果物の目録（種類、相対パス、サイズ） |

後から足した列: `scans.saved`・`title`（`0002_gallery.sql`、ギャラリー）、`scans.parent_id`・`base_frame_count`
（`0003_resume.sql`、続きの版が前の版を指す。前の版を消すと NULL になり、続きの版は残る）。
後から足したテーブル: `splat_jobs`（`0004_splat_jobs.sql`、あとで作る 3DGS の待ち行列。待っている間と学習中だけ行がある）。

`scan_frames.captured_at` と `camera`（JSONB）、`scans.capture_meta`（JSONB）は MVP では
記録するだけだが、VPS や ARCore を足すときに列を増やさず項目を追加できるようにしてある。

### 状態

スキャン: `queued → running →（partial | succeeded | failed）`、途中で `cancelled`、期限で `expired`。

全体の状態は、ステップと成果物から次の規則で決める（`scan.Summarize`）:

1. 見られる成果物（メッシュか 3DGS）が 1 つも無ければ `failed`。
2. 失敗したステップが無ければ `succeeded`（`skipped` は失敗に数えない）。
3. それ以外は `partial`。

### API

| メソッドとパス | 内容 |
| --- | --- |
| `GET /healthz` | 生存確認（依存先を見ない） |
| `GET /readyz` | DB と保存先を確認 |
| `GET /api/config` | 上限値、サーバーの構成 |
| `GET /api/scans` | ギャラリーの一覧（新しい順、期限切れを除く）。`?limit=`（最大 60）と `?after=`（前回の `nextCursor`）で続きを読む |
| `POST /api/scans` | `multipart/form-data`（`images` 複数＋任意の `metadata`）。`202 Accepted` |
| `GET /api/scans/{id}` | 状態、ステップ、成果物、待ち順 |
| `GET /api/scans/{id}/logs?step=sfm` | ステップの処理ログ（末尾 256KB） |
| `GET /api/scans/{id}/assets/{kind}` | 成果物。末尾に `/scene.sog` のようなファイル名を付けてもよい |
| `GET /api/scans/{id}/thumbnail` | ギャラリー用の縮小画像（受付時に1枚目の写真から作る JPEG、長辺 480） |
| `POST /api/scans/{id}/localize` | 位置合わせ（VPS）。項目 `image` に写真 1 枚。地図の座標系での位置・向き・一致した 3D 点の数を返す（同期。制限 80 秒）。`?near=x,y,z&facing=x,y,z` を付けると、その近くの地図の写真 6 枚とだけ照合する。`?camera=fx,fy,cx,cy`（画角）・`?engine=cli\|resident`（方式）も付けられる |
| `POST /api/scans/{id}/splat` | 3DGS を（作り直しを含めて）待ち行列に入れる。`202`。既に入っていれば `409` |
| `POST /api/ar-logs` | 「AR の検証」の記録（JSON、4MiB まで）を `ar-logs/` に保存する。`201` で保存した名前を返す |
| `POST /api/scans/{id}/resume` | 続きを撮る。`POST /api/scans` と同じ形（1 枚から）。前の版を引き継いだ新しい版を登録して `202` |
| `PATCH /api/scans/{id}` | 名前の変更（`{"title": "..."}`、80 文字まで） |
| `DELETE /api/scans/{id}` | 処理中ならキャンセル、終了済みなら削除 |

成果物の種類: `sparse_ply` / `scene_json` / `mesh_glb` / `gaussian_ply` / `gaussian_sog`。

### 作業領域（PVC）

```text
/data/scans/<uuid>/        ← COLMAP / OpenSplat の「プロジェクトルート」
  images/                  入力の写真（frame_0001.jpg ...。名前はサーバーが付ける）
  database.db              COLMAP の内部 DB（SQLite。PostgreSQL とは別物）
  sparse/0/                SfM の結果
  sparse_txt/              SfM の結果のテキスト版（要約の計算用）
  dense/                   歪み補正済みの画像とカメラ、メッシュ、テクスチャ
  output/                  配信する成果物
  logs/                    ステップごとの外部 CLI の出力
  thumbnail.jpg            ギャラリー用の縮小画像
  base/                    続きの版だけ。前の版から引き継いだ地図（完成したら消す）
    database.db            前の版の COLMAP DB（ハードリンク）
    model/                 前の版の sparse/0（ハードリンク）
    frames.txt             引き継いだ写真の名前
/data/tmp/                 位置合わせの一時作業（終わったら消す。起動時にも空にする）
/data/ar-logs/             「AR の検証」の記録（<UTC 日時>-<乱数>.json。新しい方から 100 件だけ残す）
```

続きの版は受付時に、前の版の `images/*`・`database.db`・`sparse/0/*`・`thumbnail.jpg` を
ハードリンクで引き継ぐ（容量も時間もほぼ使わない。前の版を消しても実体は残る）。
COLMAP が書き換える `database.db` だけは、ワーカーが処理の始めに `base/` から複製する。

### 入力の検証と安全性

- スキャン ID はサーバーが乱数から作る UUID。URL から受け取った ID は形式を検査してから使う。
- 写真の種類は先頭バイトで判定（JPEG / PNG のみ）。枚数、1 枚のサイズ、全体のサイズ、
  画素数、短辺の上限・下限を検証。完全に同じ写真は除く。
- DB には相対パスだけを保存し、配信の直前に「作業領域の外を指していないか」
  （`..`、絶対パス、外を指すシンボリックリンク）を確かめる。
- 外部 CLI はシェルを通さず、引数を分けて実行する。
- 受付の前に、待ち行列の件数とディスクの空きを確認する。

### アクセス制限

- アプリ自体にログインは無い（以前は共有トークン方式だったが、Cloudflare Access を前段に置く方針に変えて取り除いた）。
  公開する URL には必ず Access などの認証を置く。
- 状態を変える POST / DELETE は `Origin` を検査する。前段の認証 Cookie は別サイトのページが出したリクエストにも
  付き得るので、同じドメインの別サブドメインからの CSRF を断つために残している。
- アップロードの同時実行数、待ち行列の件数、ディスクの空きの確認で、使われすぎを防ぐ。

## 6. 復元パイプライン

実装は `server/internal/reconstruction/pipeline.go`。各ステップは外部 CLI が 0 で終わっても、
出力ファイルの存在・大きさ・先頭バイトを確かめてから成功とする。

| ステップ | コマンド | 出力 |
| --- | --- | --- |
| `sfm` | `colmap feature_extractor` → `exhaustive_matcher`（風景モードは `matches_importer`）→ `mapper` → `model_converter` | `sparse/0/`、`output/sparse.ply`、`output/scene.json` |
| `mvs`（GPU あり） | `colmap image_undistorter` → `patch_match_stereo` → `stereo_fusion` | `dense/fused.ply` |
| `mesh`（GPU あり） | `colmap poisson_mesher` → `mesh_texturer` → PLY→OBJ（Go）→ `gltfpack` | `output/mesh.glb` |
| `mesh`（GPU なし） | `colmap image_undistorter` → `delaunay_mesher --input_type sparse` → `mesh_texturer` → PLY→OBJ（Go）→ `gltfpack` | `output/mesh.glb` |
| `splat` | `opensplat <root> -n N -d D -o output/splat.ply [--cpu]` | `output/splat.ply` |
| `sog` | `splat-transform -w -g cpu splat.ply scene.sog` | `output/scene.sog` |

- SfM の結果を 2 つの分岐が共有する。分岐どうしは独立で、片方が失敗してももう片方は実行する。
- `mesh_texturer` の出力は OBJ ではなく「面ごとの UV を持つ PLY ＋ texture.png」。
  gltfpack は PLY を読めないので、Go で OBJ + MTL に書き直す（`reconstruction/obj.go`）。
- メッシュの作り方は `MESH_MODE`（`auto` / `dense` / `sparse`）で決まる。`auto` は
  `colmap version` の表示（`with CUDA` / `without GPU support`）で判定する。

### 3DGS の後回し

`SPLAT_AUTO=false`（既定）のときは 3DGS を自動では作らない。パイプラインは `splat` / `sog` を
「必要なときに『3DGS を作る』で作れます」というスキップとして記録して終わり（メッシュが失敗したときも学習しない）、
利用者が処理状況の画面かビューアで「3DGS を作る」を押したら `POST /api/scans/{id}/splat` で待ち行列に入れる。
以下は待ち行列に入った後の動き。`SPLAT_AUTO=true` かつ `SPLAT_DEFERRED=true` のとき、ワーカーは `sfm` → `mvs` → `mesh` までで止まり、メッシュが出来ていれば
スキャンを完成（`succeeded` / `partial`、保存）にして、3DGS を `splat_jobs` に入れる。`splat` / `sog` のステップは
`pending` のまま「あとで作ります」と表示する。メッシュが出来なかったときは、見られるものを作るためその場で 3DGS も学習する。

3DGS のワーカー（`jobs/splat.go`）は別の goroutine で、待ち行列から1件ずつ学習する。

- `SPLAT_YIELD=true`（CPU 向けの既定）: 位置推定・メッシュの待ち（queued / running）がある間は始めない。
  学習中にワーカーが新しいスキャンを取り出したら、学習を止めて待ち行列の元の位置に戻す（着手回数に数えない）。
  OpenSplat は途中から再開できないので、後で最初からやり直す。
- `SPLAT_YIELD=false`（GPU 向け）: 新しいスキャンと並行して学習する。
- 学習結果は別名（`splat.new.ply` / `scene.new.sog`）に書き、検証を通ってから置き換える。作り直しに失敗しても前の 3DGS は残る。
  成果物は作り直すと同じ URL のまま中身が変わるので、`Cache-Control: private, no-cache`（変わっていなければ 304）にした。
- 再起動で中断された学習は、起動時に待ち行列へ戻す。3 回中断されたら 3DGS を失敗にし、スキャンを `partial` にする。
- 削除・期限切れのときは、学習を止めて終わるのを待ってからファイルを消す。

### 焦点距離の手掛かり

撮影側は送る前に写真の EXIF から 35mm 換算の焦点距離（`FocalLengthIn35mmFilm`）を読み、メタデータで送る
（ブラウザで縮小し直すと EXIF は消える）。サーバーは写真がすべて同じ寸法で、半分以上に値があり、それらが ±5% に
収まるときだけ `camera_hint.json` に残し、`feature_extractor --ImageReader.camera_params f,cx,cy,0` で
SIMPLE_RADIAL の初期値として渡す（`f = f35 × 対角線[px] ÷ 43.27`）。COLMAP はこれを事前値（Prior）として扱う。

続きの版（`base/` がある）の `sfm` は、前の版の結果から始める:

| 手順 | 続きの版での違い |
| --- | --- |
| `feature_extractor` | DB に既にある写真は COLMAP が飛ばす（`IMAGE_EXISTS`）。今回の写真だけを抽出 |
| `exhaustive_matcher` | マッチ済みの組は飛ばす（全組マッチ済みの DB で再実行すると約 1.7 秒で終わることを確認） |
| `mapper` | `--input_path base/model --output_path sparse/0 --Mapper.fix_existing_frames 1`。前の版のカメラ位置を固定し、今回の写真を 1 枚ずつ登録 |
| 判定 | 今回の写真が 1 枚も入らなければ失敗（前の版と同じものを作り直すだけになるため） |

### 位置合わせ（VPS）

実装は `server/internal/vps`。地図は SfM の結果そのもので、作り直さない。

1. 地図の `sparse/0` をテキストに変換し、写真の一覧とカメラ（寸法）を読む。
2. 地図の `database.db` を一時ディレクトリに複製し、写真を `vps_query.jpg` として置く。
3. `feature_extractor`。写真の寸法が地図のカメラと同じなら `--ImageReader.existing_camera_id` で焦点距離を使い回す。
4. `matches_importer --match_type pairs`。地図の写真から最大 60 枚を等間隔に選んで突き合わせる。手がかり
   （`?near=x,y,z&facing=x,y,z`。前回分かったカメラの位置といまのレンズの向き）があれば、「向きの違い（ラジアン）＋
   距離 ÷ 手がかりから地図の写真までの距離の中央値」が小さい 6 枚だけにする。
5. `image_registrator --input_path sparse/0`。2D-3D の対応からカメラの位置と向きを解き、1 枚だけ追加する。
6. 結果をテキストに変換し、写真の位置（`C = -Rᵀt`）と向き（R の 3 行目）、3D 点に対応づいた特徴点の数を返す。

同時に 1 件だけ実行する（2 件目は `429`）。登録されなかったときは `localized: false`（エラーではない）。
地図の写真の一覧とカメラは、同じ地図（`images.bin` の更新時刻と大きさが同じ）なら前回読んだものを使い、1 の変換を省く。

#### 常駐版（`VPS_ENGINE=auto`、既定）

`server/internal/vps/resident.go` と `vpsd.py`。ワーカーが Python（`/opt/vpsd`。pycolmap 4.2.1・numpy・Pillow）の
プロセスを 1 つ起動したままにし、標準入出力で 1 行 1 件の JSON をやり取りする。地図（写真ごとの「3D 点に対応づいた
特徴点」の記述子とその 3D 点）は読んだらメモリに置いたまま（2 つまで）。1 回の位置合わせは:

1. 写真の SIFT（pycolmap。地図を作ったときと同じ既定の設定・長辺 1600）。
2. 地図の写真（手がかりが無ければ等間隔に 60 枚、あれば近い 6 枚）ごとに、記述子の内積で突き合わせる（numpy）。
   判定は COLMAP と同じ（角度の距離 0.7 以下・比 0.8・相互に一番）。
3. 2D-3D の対応から `pycolmap.estimate_and_refine_absolute_pose`（LO-RANSAC＋詰め）。一致 30 点以上で「分かった」。
   画角（`?camera=fx,fy,cx,cy`）が来ればそれ、地図のカメラと寸法が同じならそのカメラ、無ければ焦点距離も推定する。

手元（Mac、地図 66 枚。地図からその写真を除いて照合）で、手がかり無し 1.7 秒（照合 0.6 秒）、近い 6 枚 0.9 秒、
位置は地図での本当の位置と 0.01 以内。照合は行ごとの一番を argmax、相互に一番かを「列の最大値と同じか」で見る
（列ごとの argmax はメモリを飛び飛びに読むので 1 枚 31ms かかり、最初の書き方では本番で地図 60 枚に 10〜15 秒かかった。
CLI は同じ写真で 37 秒）。地図に入らなかった写真（白い壁）は見つからなかった
（CLI と同じ）。起動できなければ（Python や pycolmap が無い）1 分は試さずに CLI を使う。落ちた・時間切れになったら
止めて、次の依頼で起動し直す。`VPS_ENGINE=cli` で CLI だけ、`resident` で常駐版だけ。1 回ごとに
`?engine=cli|resident` でも選べ、応答の `engine` に使った方式が出る。

かかる時間（本番の worker、CPU 4 スレッド、地図 66 枚、2026-11-27）: 地図の変換 0.9 秒、特徴抽出 1.9 秒、照合は
組の数によらない約 5 秒に 1 組あたり約 0.5 秒（1 組 5.3 秒、4 組 7.1 秒、13 組 13.9 秒、60 組 35.8 秒）、登録 0.6 秒、
結果の変換 0.9 秒。照合がほとんどなので、速くするには組を減らす。写真の特徴点を減らしても（2048 点で 13 組 9.4 秒）、
総当たりの照合（`--SiftMatching.cpu_brute_force_matcher 1`。1 組 7.1 秒、4 組 21 秒）にしても、
`OMP_NUM_THREADS=1` でも（1 組 5.3 秒）速くならなかった。近い 4〜13 組だけでも、60 組のときと同じ位置（差 1cm 以内）が出た。
位置と向きは `scene.json` と同じ座標系なので、画面は `up` と `center` を使って真上から見た地図に描く
（`web/src/resume/mapView.ts`）。

学習用の解説は [docs/learning/](learning/) にある。

## 7. 配備

```text
ieyoukan/3d-scanner
  web/                    Vite + React
  server/                 Go
  deploy/docker/          Dockerfile
  charts/3d-scanner/      Helm chart
  docker-compose.yml      手元で全体を動かす構成
  docs/                   設計書・調査記録・学習ノート

ieyoukan/home-manifests
  argocd-apps/3d-scanner.yaml           Argo CD Application（上の chart を GitHub から参照）
  argocd-apps/3d-scanner-secrets.yaml   SealedSecret を先に同期する Application
  apps/3d-scanner/                      SealedSecret の置き場
```

Helm chart の要点（詳細は `charts/3d-scanner/values.yaml` のコメント）:

- web・api・worker の 3 つの Deployment。web と api は `RollingUpdate`、worker は `replicas: 1` 固定で `Recreate`。
- イメージのタグ（`web/api/worker.image.tag`）は必須。無いと描画を止める（存在しないタグで Pod を作らず、
  Argo CD は今動いているものをそのまま残す）。
- api と worker は同じ作業領域の PVC を使うので、両方に `3d-scanner/data-volume` のラベルを付けて互いに引き寄せる
  （`requiredDuringScheduling` の podAffinity。最初の 1 つは相手が居なくても載る）。
- 作業領域の PVC と、PostgreSQL（StatefulSet、1 レプリカ）の PVC。どちらも `ReadWriteOnce`。
  `postgresql.enabled=false` で既存の DB に切り替えられる。
- 秘密の値は `existingSecret` で受け取る。未設定なら `helm template` の時点で止まる。
- 非 root（api と worker は UID 10001、web は nginx の 101）、読み取り専用のルートファイルシステム、権限の昇格なし。
- worker の内部用 HTTP（8081）は Ingress に出さない。`networkPolicy.enabled` で api の Pod からだけに絞れる。
- 変えられる値: イメージ名とタグ、Ingress のホスト、StorageClass、PVC の容量、DB の接続先、
  GPU リソース、保存期間、各種の上限とパイプラインの設定。

## 8. テストと検証

何を確認し、何が未検証かは [README の「検証の記録」](../README.md#検証の記録) にまとめてある。

## 9. この先の見通し

実装済み: 保存した SfM の特徴点と新しい写真の対応づけ（PnP + RANSAC による Relocalization）、
追加撮影の座標合わせとモデルの更新、前回の撮影位置と今回の位置の可視化。

- 撮影中の連続した追跡。いまは写真 1 枚ごとにサーバーで 10〜20 秒かかる。端末側の追跡（WebXR / ARCore）で
  位置合わせの間をつなぐ。
- AR 表示: 位置合わせの結果を基準に、3D データや目印を現実の映像に重ねる。
- 撮影時の端末姿勢（ARCore / VIO）の記録。`scan_frames.camera` に入れる想定。
- 次に撮るべき位置の提示（地図の上で、写真が少ない方向を示す）。
- 地図が大きくなったときの突き合わせ相手の選び方（vocabulary tree による画像検索）。

## 10. 参考 URL

調査した URL と、そこから採用した点は [docs/research.md](research.md) に記録した。

## 11. 初版からの変更点

| 項目 | 初版の案 | 実装 | 理由 |
| --- | --- | --- | --- |
| Helm chart の場所 | `home-manifests/apps/3d-scanner/` | アプリのリポジトリの `charts/3d-scanner/` | 実装指示（アプリに chart を置き、home-manifests からは GitHub 経由で参照）に従った。既存の他アプリとも同じ形 |
| Pod の構成 | `web` と `api` を別の Deployment | 1 つの Deployment（Go が Web も配る） | 同一オリジンになり CSRF 対策と CSP が単純になる。Pod が 1 つで済む |
| メッシュ（GPU なし） | 記載なし（MVS 前提） | `delaunay_mesher --input_type sparse` による簡易メッシュ | クラスタに GPU が無く、`patch_match_stereo` を実行できないため。粗いが CPU で数秒 |
| `mesh_texturer` の出力 | OBJ + MTL + テクスチャを想定 | 面ごとの UV を持つ PLY + PNG | COLMAP 4.2.1 のソースで確認。Go で OBJ に変換してから gltfpack に渡す |
| 作業領域の構成 | `colmap/database.db`、`colmap/sparse/` | 直下に `database.db`、`sparse/0/` | OpenSplat がプロジェクトルート直下の `images/` と `sparse/0/` を読むため |
| ステップ名 | `sfm, mvs, mesh, splat, conversion` | `sfm, mvs, mesh, splat, sog` | 変換は 2 種類（GLB 化は mesh に含め、SOG 化を独立させた）。SOG だけ失敗しても PLY で見られることを表せる |
| 成果物 | `mesh_glb, gaussian_ply, gaussian_sog, sparse_ply` | 左に加えて `scene_json` | ビューアの向きと初期視点を決めるため |
| アップロード | 分割アップロードの検討 | 1 リクエスト＋ブラウザ側での縮小 | 長辺 2048px に縮めれば 80 枚でも 100MB に収まる。分割は必要になってから |
| 公開 URL | `scanner.youkan.uk` は候補 | Application の values で指定 | DNS とトンネルの経路は Ingress Controller が作る。実際の公開はマージ後 |
| 保存期間 | すべて 24 時間で削除（長期保存は範囲外） | 完成したものはギャラリーに保存して残す（`KEEP_COMPLETED`、既定 true） | 利用者の要望。撮った 3D データを手元に残したい。失敗・中止したものは従来どおり期限で消す |
| 3DGS の作成時期 | メッシュと続けて作る | 既定は自動では作らず、「3DGS を作る」を押したものだけ待ち行列で作る（`SPLAT_AUTO`）。学習中は新しいスキャンに順番を譲る（`SPLAT_YIELD`） | GPU が無く CPU で数十分かかるため。利用者の要望で、要るものだけ手動で作る |
| 孤児ディレクトリの掃除 | DB に行の無い作業ディレクトリは消す | 保存したスキャンには目印（`saved`）を置き、DB に行が無くても消さない。起動時に保存済みのものへ目印を付け直す | DB を作り直すと、保存した 3D データまで孤児として消えた（検証環境で実際に起きた） |
| 入力 | 写真 | 写真に加えて動画（ブラウザで写真に変換して送る） | 利用者の撮り方（歩きながら 1 周を 10〜13 秒）に合う。サーバーの処理と API を変えずに済む |
| VPS | 次のフェーズ | 写真 1 枚の位置合わせと、続きを撮る（前の版を引き継いだ新しい版） | 利用者の要望。保存した 3D データに後から撮り足したい。前の版を書き換えないので、追加がうまくいかなくても元に戻す必要がない |
