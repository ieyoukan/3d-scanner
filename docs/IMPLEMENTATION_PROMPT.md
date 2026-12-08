# 実装エージェント用プロンプト：3D Scanner MVP

あなたは、フロントエンド・Goバックエンド・3D再構成CLI・Helm/Argo CDを扱う実装エージェントです。**設計だけで終わらず、手が届く範囲の実ファイルを作成・テスト・コミットし、動作可能なMVPを実装してください。** 日本語で学べるコードと資料を重視します。
研究でとりあえず使ってみて今後育てられるものを試せるように作ります

## 0. 作業先

- アプリリポジトリ: `https://github.com/ieyoukan/3d-scanner` （空のリポジトリから開始できる想定）
- GitOpsリポジトリ: `/Users/e245719/Documents/GitHub/home-manifests`、GitHub上の同一リポジトリは `https://github.com/ieyoukan/home-manifests`
- 仕様: 同梱の `ARCHITECTURE.md` を最初に読み、そちらと本指示を両方守る。
- ローカルの絶対パスが開けない場合はアクセス可能なGitHubリポジトリを確認し、勝手に別の保存先に置いたことにしない。可能な範囲の成果物を作り、未実行の操作を明記する。

## 1. 調査をしてから実装する

次のURLを必ず開き、現在の仕様・CLI・ライセンスを確認し、`docs/research.md` に**参考URL・確認日・実装に採用した点**を日本語で記録すること。ブラウザでUIの参考画面も確認する。スクリーンショットや固有デザインをそのままコピーしない。

### UI参考

- Polycam Object Mode: https://learn.poly.cam/hc/en-us/articles/27425185907348-How-to-Use-Object-Mode
- Scaniverseの撮影～生成導線: https://www.nianticspatial.com/capture/scaniverse-getting-started
- Scaniverse撮影技術: https://www.nianticspatial.com/docs/scaniverse/techniques/
- RealityScan: https://www.realityscan.com/
- PlayCanvas Viewer: https://playcanvas.com/viewer
- SuperSplat Editor: https://superspl.at/editor

### 技術参考

- COLMAP CLI: https://colmap.github.io/cli.html
- COLMAP Tutorial: https://colmap.github.io/tutorial.html
- OpenSplat: https://github.com/WebODM/OpenSplat
- PlayCanvas SplatTransform: https://developer.playcanvas.com/user-manual/splat-transform/
- SuperSplat Viewer実装: https://github.com/playcanvas/supersplat-viewer
- gltfpack: https://github.com/zeux/meshoptimizer/blob/master/gltf/README.md
- MDNカメラ: https://developer.mozilla.org/ja/docs/Web/API/MediaDevices/getUserMedia
- ホームクラスタ: https://github.com/ieyoukan/home-manifests

特に、`COLMAP mesh_texturer` の利用可否／出力形式、`OpenSplat` の入力ディレクトリ・CLI・CPU/GPU可否、PLY→SOG変換、OBJ＋テクスチャ→GLB変換、ブラウザにおけるカメラ権限・HTTPS・大容量アップロードの制限を調べてからコードを書くこと。環境に合わないコマンドを想像で書かない。

## 2. MVPのユーザー体験

スマホブラウザでページを開く → 写真を複数撮る（あるいはギャラリーから複数選択） → サムネイルを確認して不要な写真を削除 →「3Dモデルを生成」→ Go APIにアップロード → SfM → MVSでMeshとテクスチャ／OpenSplatで3DGS → 進捗・エラー表示 → Mesh/3DGSをタブ切り替えで3D閲覧 → GLB/PLY/SOGの取得。

MVPは**VPS・再訪問・ユーザー認証・スキャン履歴の長期保存を実装しない**。ただしジョブメタデータはPostgreSQL、処理データはPVCに保存し、有効期限で消す。次のフェーズでVPSやARCoreを追加できるよう、撮影日時・カメラ情報を拡張できるデータ設計にする。

## 3. 技術構成

- フロント: **Vite + React + TypeScript**。CSSなどを利用し、スマホファーストの独自UI。
- バック: **Go**。HTTP API、PostgreSQLによるジョブ管理、外部CLIプロセスの実行とステップ状態管理。
- SfM: **COLMAP** `feature_extractor`, `exhaustive_matcher`, `mapper`。
- MVS: **COLMAP** `image_undistorter`, `patch_match_stereo`, `stereo_fusion`, `poisson_mesher`、利用可能なら`mesh_texturer`。
- Mesh出力: OBJ等から`gltfpack`で **GLB** へ。
- 3DGS: **OpenSplat** でCOLMAPの疎な再構成から **PLY**、さらに`SplatTransform`で **SOG**。
- Viewer: Three.js/GLTFLoader等でGLB、PlayCanvas系公式OSSでSOG/PLY。ビューワは初期視点・回転・パン・ズームに対応。
- インフラ: Dockerコンテナ、Kubernetes/Helm/Argo CD、Proxmox CSI `proxmox-data`。
- **PythonでWeb APIやワーカーを実装しない**。C++/CLI/Nodeツールの利用は可。外部ツールのランタイム依存まで無条件に禁止しない。

## 4. UIをきちんと実装する

デザイン案は撮影中心のスマホUI。主なページは `/`（撮影）、`/scans/:id`（処理中）、`/scans/:id/view`（3D閲覧）。

- 撮影画面: 目立つカメラ映像、下部シャッター、撮影枚数、写真追加、サムネイル一覧、簡単な撮影ガイド。
- 写真レビュー: 個別削除、残り枚数、画像不足やピンぼけに対する説明、開始ボタン。
- 処理画面: `SfM / MVS・Mesh / 3DGS / 完成` を進行状況と説明つきで表示。処理ログは折りたたむ。架空の進捗%を作らない。
- 3D画面: 可能な出力のタブのみ有効、Mesh/GSの切替、リセット、ダウンロード。部分成功を隠さない。
- コンポーネントは`CaptureView`, `FrameGallery`, `UploadPanel`, `ReconstructionProgress`, `MeshViewer`, `SplatViewer`程度に分ける。
- Android Chromeでの実機確認を重視し、カメラ権限を拒否した場合は写真アップロードに切り替える。
- 色・余白・フォントサイズなどは独自に整理する。Polycam/Scaniverse等は導線の参考でありクローンを作らない。

## 5. Goの設計・品質

- `net/http` または小さなルーターで `POST /api/scans`, `GET /api/scans/{id}`, `GET /api/scans/{id}/assets/{kind}`, `DELETE /api/scans/{id}`, `GET /healthz` 等を実装する。
- PostgreSQLにジョブ・ステップ・アセットの状態を保存。マイグレーションをソース管理する。
- 外部CLI呼び出しはコマンド文字列をshellへ渡さず、`exec.CommandContext`で**引数を分けて**実行。タイムアウト、キャンセル、ログ保存、失敗時のstderrと終了コードを扱う。
- 処理の順番をテスト可能な`Runner`インターフェース等で表現する。ただし抽象化を過剰にしない。
- SfMを共通入力とし、MVS系と3DGS系がそれぞれ独立して失敗/成功するようにする。再構成結果の存在・サイズを検証してから「成功」にする。
- `queued / running / partial / succeeded / failed / cancelled / expired`を明示。起動時の中断ジョブの扱いと、保存期限の削除処理も作る。
- 画像型・枚数・ファイルサイズ・ピクセル数・パス・プロセス時間の上限を設定し、アップロードを無制限に受け付けない。パストラバーサル対策とディスク容量チェックを行う。
- 公開時のプライバシー保護のため、トークン／Cloudflare Access等の簡易保護、結果配信への認可、適切な有効期限を用意する。秘密情報をGitに書かない。
- 「APIは成功したが変換処理はダミー」という状態でMVP完成と報告しない。

## 6. home-manifestsへのHelm配備
アプリにまずhelmchartを書いて、githubを利用してhome-manifestにそのchartを使う形でapplicationを作って。

- Helmのvaluesでイメージ名・タグ、Ingressのホスト、storageClass、PVC容量、DBの接続先、GPUリソース、保存期間を変えられるようにする。
- workspace PVC、DB PVCは `storageClassName: proxmox-data` / `ReadWriteOnce`。Go APIと処理ワーカーはMVPでは同じPod・1レプリカとしてボリューム競合を避ける。
- PostgreSQLを自前で構築する場合は単一replicaのStatefulSet、既存DB利用にも切り替え可能にする。
- Secretを作る必要があれば既存のSealedSecret運用または`existingSecret`を使い、**平文の資格情報をコミットしない**。
- gpuは内蔵gpu程度
- Ingressは既存のCloudflare運用に合わせる。`scanner.youkan.uk`
- Helmのlint/template、起動ヘルスチェック、PVCマウント、Argo CD Applicationの参照先を確認する。
- GitHub ActionsでViteとGoのビルド・テスト、必要ならコンテナビルドとGHCR pushを実装。実行できなかったCIやクラスタデプロイは「未検証」と報告する。

## 7. 日本語の学習用コードが最重要

**あなたの仕事は動く実装を作ることであると同時に、開発者がSfM/MVS/3DGSとGo/Webを理解できる教材を作ること。**

- 日本語でコードコメントを書く。ただの逐語訳（「変数を代入」など）は避け、**なぜ・何を保証するために**を解説する。
- Goは各処理の入口と出口に、受け取るデータ・返すデータ・副作用・失敗条件を簡潔に書く。
- 3D復元に関するCLI呼び出しには「入力、出力、数学的な意味」を日本語で説明する。
- TypeScriptはReactの状態遷移と撮影権限・ファイル管理・アップロードの流れをコメントで説明する。
- データベース、PVC、ジョブの排他、ボリュームの`ReadWriteOnce`、GPU有無の扱いもコメントと日本語ノートに残す。
- `docs/learning/01-capture.md`、`02-sfm.md`、`03-mvs.md`、`04-gaussian-splatting.md`、`05-go-jobs.md`、`06-helm-proxmox-csi.md` を作る。それぞれ「入力→処理→出力→よくある失敗→確認方法」で説明。
- READMEは日本語で、環境構築、開発実行、Docker、Helm、テスト、写真の撮り方、API例、使用したOSSライセンスを記載する。
- コードは短い関数・理解しやすい命名・明示的なエラー処理を重視する。自動生成コードに頼って説明を省略しない。

## 8. テストと完了条件

実装完了と呼ぶための最低条件:

1. Viteのビルド・型チェックが成功する。
2. `go test ./...` と `go vet ./...` が成功し、API入力・状態遷移・キャンセル・CLI実行のユニットテストがある。
3. `helm lint` と `helm template` が成功する。
4. サンプル画像でCOLMAP SfMを**本当に実行して**疎な点群が得られる。
5. 対応環境ならMVS→GLB、OpenSplat→PLY→SOGを実行し、実際にViewerで表示する。未実行なら正確に「未検証」とし、必要な前提・実行コマンドを提示する。
6. 失敗した処理が成功表示にならず、Meshのみ成功などの部分成功を扱える。
7. スマホ撮影／写真選択／アップロード／処理状況／Viewerの導線がつながっている。

## 9. 実行手順・報告

1. 現状リポジトリとクラスタ構成を読む。調査の根拠と技術上の制約をまとめる。
2. `3d-scanner`にVite/Goのプロジェクトを作成。API→ジョブ→CLI→UI→Viewerを段階的に接続する。
3. 各機能を追加したらテスト・ビルドし、失敗を修正する。
4. `home-manifests`にArgo CD Applicationを追加。テンプレートを検証する。
5. README・設計・学習ノートを整え、コードをコミットする。安全上必要ならPRにして差分を確認可能にする。
6. 最終回答は日本語で、**変更ファイル、実装済み機能、実行したコマンドと結果、未検証事項、起動・デプロイ方法、参考URL**を報告する。実行していないことを実行したと主張しない。

**重要**: 調査や設計だけで止まらず実装を最後まで進める。ただしクラスタにGPUがない・ローカルパスにアクセスできない・依存バイナリがないときは捏造や危険な回避をせず、テスト可能な範囲を完成させ、残る作業と阻害要因を具体的に示すこと。
