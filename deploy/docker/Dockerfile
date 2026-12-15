# syntax=docker/dockerfile:1
#
# 3D Scanner のコンテナイメージ。役割ごとに分ける（--target で選ぶ）:
#
#   web     画面（Vite でビルドした静的ファイル）を nginx で配る。数十 MB。画面だけ直したときはこれだけ作り直す
#   api     Go の API（受付・状態・成果物の配信）。OS の道具を含まない distroless の上に Go の単一バイナリだけ
#   worker  Go のワーカー（復元ジョブ・3DGS・位置合わせ）と、3D 復元の外部 CLI 一式（COLMAP・OpenMVS・OpenSplat 等）
#
# なぜ分けるのか: 1 つのイメージ・1 つの Pod にまとめていたころは、画面を少し直してデプロイするだけで
# 処理中の 3D 生成が止められ（Pod を入れ替えるため）、数十秒つながらなくなった。分ければ画面と API は止めずに
# 入れ替えられ、重い worker のイメージはほとんど作り直さずに済む。
#
# ステージ構成:
#   cpp-build-base   C++ ツールをビルドするための共通の開発パッケージ（Debian 13）
#   colmap-build     COLMAP（SfM・歪み補正・位置合わせ）
#   openmvs-build    OpenMVS（密な復元・メッシュ化・テクスチャ。CUDA 版では密な復元に GPU を使う）
#   opensplat-build  OpenSplat（3D Gaussian Splatting の学習）
#   gltfpack-build   gltfpack（OBJ → GLB 変換）
#   node-tools       splat-transform（PLY → SOG 変換、Node.js 製）
#   vpsd-build       常駐の位置合わせ（pycolmap・numpy・Pillow）を入れた Python の仮想環境
#   worker-libs      実行に要る共有ライブラリのパッケージ名（と CUDA 版では CUDA のライブラリ）を、ビルドした実行ファイルから割り出す
#   web-build / server-build
#   web / api / worker   最終イメージ
#
# 版の選び方（2026-11 時点）:
#   worker の土台は Debian 13（trixie、現行の安定版）。CGAL 6・nanoflann・libjxl など OpenMVS v2.4.0 の依存が apt でそろう。
#     Ubuntu 26.04 LTS も試したが、Boost 1.90 では boost_system の CMake 設定が無くなっていて（1.69 からヘッダのみ）、
#     OpenMVS v2.4.0 の設定（Boost の system を要求する）が通らなかった。Ubuntu である必要は無い。
#   api は distroless（Debian 13 を土台にした、シェルもパッケージ管理も無い最小のイメージ）。Go の単一バイナリだけを置く。
#   web は nginx の非 root 版（Alpine）。
#   Node.js 26（Active LTS "Lithium"）、Go 1.27（最新）。
#   COLMAP はソースからビルドする: ディストリの COLMAP は古く（Debian 13 は 3.10、Ubuntu 26.04 でも 3.12。
#     ディストリはリリース時の版で固定する）、どのディストリの版も CUDA なしでビルドされている（COLMAP 公式の手順に記載）。
#     Homebrew は最新版（4.2.1）を追いかけるが、macOS 向けなのでコンテナには使えない。
#
# worker は既定で CPU 用。WORKER_VARIANT=cuda で GTX 1060（Compute Capability 6.1）用に作る。
#   CUDA は 12.9（Pascal を扱える最後の系列 12.x の最新）。13 で Pascal が外れたので上げない。
#   ドライバーは 580 系列（Pascal を扱える最後の系列。CUDA 12.9 を動かせる）。

ARG DEBIAN_VERSION=trixie
ARG NODE_VERSION=26
ARG GO_VERSION=1.27
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:stable-alpine
ARG DISTROLESS_IMAGE=gcr.io/distroless/static-debian13:nonroot
ARG WORKER_VARIANT=cpu

# ----------------------------------------------------------------------------
# C++ ビルド用の共通ベース
# ----------------------------------------------------------------------------
FROM debian:${DEBIAN_VERSION} AS cpp-build-base
ENV DEBIAN_FRONTEND=noninteractive
# COLMAP 公式の doc/install.rst（4.2.1）から GUI(Qt) と MKL を除いたものに、OpenMVS（nanoflann・libjxl・
# Boost の iostreams/serialization・画像形式）と OpenSplat（OpenCV、libtorch の入手に使う pip）の分を足したもの。
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates git cmake ninja-build build-essential unzip pkg-config \
        libboost-program-options-dev libboost-graph-dev libboost-system-dev \
        libboost-iostreams-dev libboost-serialization-dev libboost-thread-dev \
        libeigen3-dev libopenimageio-dev openimageio-tools libmetis-dev \
        libgoogle-glog-dev libsqlite3-dev libglew-dev libcgal-dev libceres-dev \
        libsuitesparse-dev libgmp-dev libmpfr-dev \
        libnanoflann-dev libjxl-dev libpng-dev libjpeg-dev libtiff-dev zlib1g-dev \
        libopencv-dev python3-pip \
    && rm -rf /var/lib/apt/lists/* \
    # OpenImageIO の CMake 設定は OpenCV の include ディレクトリの存在を要求する（COLMAP 公式手順の回避策）。
    && mkdir -p /usr/include/opencv4

# 並列コンパイル数。COLMAP は1ファイルあたり 1〜2GB のメモリを使うことがあるので、8GB の環境では 4 程度にする。
ARG BUILD_JOBS=4

FROM cpp-build-base AS cpp-build-cpu
ENV COLMAP_CUDA=OFF OPENMVS_CUDA=OFF OPENSPLAT_GPU=CPU

FROM cpp-build-base AS cpp-build-cuda
# CUDA Toolkit は使う部品だけを NVIDIA の redist から入れる（apt でない理由は install-cuda.sh）。
# 12.8 以降は GCC 14 に対応しているので、OS の標準のコンパイラのまま nvcc を使える
# （以前の Debian の 12.4 は GCC 13 を要り、Debian の Ceres・OpenCV〔GCC 14〕と libstdc++ が食い違ってリンクできなかった）。
# CUDA_REDIST_SHA256 は redistrib_<版>.json の sha256。版を変えたら json を取って sha256sum で書き直す。
# 部品: COLMAP・OpenMVS が使うのは cudart・curand（と実行時のドライバー）。libtorch の CMake は nvrtc・nvtx・profiler_api の
# ヘッダーを見る。cuBLAS・cuFFT などは libtorch が自分の写しを同梱しているので入れない（xz で約 2.2GB 減る）。
ARG CUDA_VERSION=12.9.2
ARG CUDA_REDIST_SHA256=236b051e6c7915a31ed9da369ea74ddb5b0fbf77eb1dffc10640e7ce6ed10257
COPY deploy/docker/install-cuda.sh /usr/local/bin/install-cuda.sh
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && install-cuda.sh "${CUDA_VERSION}" "${CUDA_REDIST_SHA256}" /usr/local/cuda \
        cuda_nvcc cuda_cudart cuda_cccl cuda_nvrtc cuda_nvtx cuda_profiler_api cuda_cuobjdump libcurand \
    && echo /usr/local/cuda/lib > /etc/ld.so.conf.d/cuda.conf \
    && ldconfig
# LIBRARY_PATH: GPU の無いビルド機では libcuda.so（ドライバー）が無いので、リンクだけ stub で済ませる（実行時はドライバーのもの）。
ENV COLMAP_CUDA=ON OPENMVS_CUDA=ON OPENSPLAT_GPU=CUDA \
    PATH=/usr/local/cuda/bin:${PATH} CUDA_HOME=/usr/local/cuda CUDAToolkit_ROOT=/usr/local/cuda \
    LIBRARY_PATH=/usr/local/cuda/lib/stubs

# ----------------------------------------------------------------------------
# COLMAP
# ----------------------------------------------------------------------------
FROM cpp-build-${WORKER_VARIANT} AS colmap-build
ARG COLMAP_VERSION=4.2.1
ARG BUILD_JOBS
RUN git clone --depth 1 --branch ${COLMAP_VERSION} https://github.com/colmap/colmap.git /src/colmap
# 主なオプションの意図:
#   CUDA_ENABLED         CUDA 版では画面のない環境でも SIFT・PatchMatch に GPU を使える。
#   GUI_ENABLED=OFF      Qt 不要。
#   ONNX_ENABLED=OFF     学習ベースの特徴量（ALIKED 等）を使わないので onnxruntime を入れない。
#   LSD_ENABLED=OFF      LSD（線分検出）は AGPL。使わないので外し、COLMAP 本体を BSD のまま保つ。
#   DOWNLOAD_ENABLED=OFF 実行時にモデル等を自動ダウンロードさせない。
#   CGAL_ENABLED=ON      delaunay_mesher（簡易メッシュ）に必要。
RUN cmake -S /src/colmap -B /src/colmap/build -GNinja \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX=/opt/colmap \
        -DCUDA_ENABLED="${COLMAP_CUDA}" \
        -DCMAKE_CUDA_ARCHITECTURES=61 \
        -DGUI_ENABLED=OFF \
        -DONNX_ENABLED=OFF \
        -DLSD_ENABLED=OFF \
        -DDOWNLOAD_ENABLED=OFF \
        -DCGAL_ENABLED=ON \
        -DTESTS_ENABLED=OFF \
        -DCCACHE_ENABLED=OFF \
    && ninja -C /src/colmap/build -j ${BUILD_JOBS} install \
    && if [ "${COLMAP_CUDA}" = ON ]; then /opt/colmap/bin/colmap version | grep -F 'with CUDA'; fi \
    && strip /opt/colmap/bin/colmap \
    && rm -rf /opt/colmap/include /opt/colmap/lib /src/colmap/build

# ----------------------------------------------------------------------------
# OpenMVS（AGPL-3.0。別の実行ファイルとして呼ぶだけなので、このアプリのコードには影響しない）
# ----------------------------------------------------------------------------
FROM cpp-build-${WORKER_VARIANT} AS openmvs-build
ARG OPENMVS_VERSION=v2.4.0
ARG BUILD_JOBS
RUN git clone --depth 1 https://github.com/cdcseacave/VCG.git /src/vcglib \
    && git clone --depth 1 --recurse-submodules --shallow-submodules --branch ${OPENMVS_VERSION} \
        https://github.com/cdcseacave/openMVS.git /src/openMVS
# v2.4.0 は OpenCV 4.11 で追加された定数 cv::IMWRITE_JPEGXL_QUALITY（値 640）を使うが、Debian 13 の OpenCV は 4.10。
# この定数は .jxl で書き出すときだけ使う（このアプリは書き出さない）ので、値に置き換えてビルドする。
RUN grep -rl "cv::IMWRITE_JPEGXL_QUALITY" /src/openMVS | xargs -r sed -i 's/cv::IMWRITE_JPEGXL_QUALITY/640/g' \
    && cmake -S /src/openMVS -B /src/openMVS/build -GNinja \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_INSTALL_PREFIX=/opt/openmvs \
        -DVCG_ROOT=/src/vcglib \
        -DOpenMVS_USE_CUDA="${OPENMVS_CUDA}" \
        -DCMAKE_CUDA_ARCHITECTURES=61 \
        -DOpenMVS_USE_PYTHON=OFF \
    # CUDA コンパイラの確認に失敗すると、OpenMVS は「Continuing without it」と出して CPU 版でビルドを続ける。黙って外れないよう確かめる。
    && if [ "${OPENMVS_CUDA}" = ON ]; then grep -q 'PatchMatchCUDA.cu' /src/openMVS/build/build.ninja; fi \
    && cmake --build /src/openMVS/build -j ${BUILD_JOBS} \
    && cmake --install /src/openMVS/build \
    && mkdir -p /opt/openmvs/run \
    # 使う 4 つだけを持ち出す（Interface 系の他の形式・ビューア・テストは使わない）。
    && for b in InterfaceCOLMAP DensifyPointCloud ReconstructMesh TextureMesh; do \
         cp /opt/openmvs/bin/OpenMVS/$b /opt/openmvs/run/$b && strip /opt/openmvs/run/$b; \
       done \
    && rm -rf /src/openMVS/build

# ----------------------------------------------------------------------------
# OpenSplat
# ----------------------------------------------------------------------------
FROM cpp-build-${WORKER_VARIANT} AS opensplat-build
ARG OPENSPLAT_VERSION=v1.2.2
ARG TORCH_VERSION=2.13.0
ARG TORCH_CUDA_VERSION=2.6.0
ARG BUILD_JOBS
# libtorch は「CPU 版の Python wheel」の中身（lib / include / cmake 設定）だけを使う（arm64 向けの公式 zip が無いため）。
# --python-version: libtorch の .so は Python の版に依らないが、wheel は Python の版ごとに分かれている。
#   OS の Python に合う wheel が無いことがあるので、wheel が確実にある版を指定する。
RUN if [ "${OPENSPLAT_GPU}" = CUDA ]; then \
        curl --fail --location --retry 3 -o /tmp/libtorch.zip \
            "https://download.pytorch.org/libtorch/cu124/libtorch-cxx11-abi-shared-with-deps-${TORCH_CUDA_VERSION}%2Bcu124.zip" \
        && unzip -q /tmp/libtorch.zip 'libtorch/lib/*' 'libtorch/include/*' 'libtorch/share/*' -d /opt/pytorch \
        && mv /opt/pytorch/libtorch /opt/pytorch/torch \
        && rm /tmp/libtorch.zip \
        && cuobjdump --list-elf /opt/pytorch/torch/lib/libtorch_cuda.so > /tmp/torch-archs \
        && grep -m1 -E 'sm_6[01]' /tmp/torch-archs && rm /tmp/torch-archs; \
    else \
        pip download --no-deps --only-binary=:all: --python-version 3.12 --dest /tmp/whl \
        --index-url https://download.pytorch.org/whl/cpu "torch==${TORCH_VERSION}" \
        && mkdir -p /opt/pytorch \
        && { unzip -q -o /tmp/whl/torch-*.whl 'torch/lib/*' 'torch/include/*' 'torch/share/*' 'torch.libs/*' -d /opt/pytorch \
             || [ $? -eq 11 ]; } \
        && rm -rf /tmp/whl; \
    fi \
    && test -f /opt/pytorch/torch/share/cmake/Torch/TorchConfig.cmake
RUN git clone --depth 1 --branch ${OPENSPLAT_VERSION} https://github.com/WebODM/OpenSplat.git /src/opensplat
# CUDA 版: libtorch の CMake（Caffe2/public/cuda.cmake）は、NVTX3 のヘッダーを使う側のソースの third_party で探し、
# 見つからないと CUDA 12.9 にはもう無い旧 nvToolsExt に頼って止まる。CUDA の redist の nvtx3（cuda_nvtx）を直接渡す。
RUN nvtx="$([ "${OPENSPLAT_GPU}" = CUDA ] && echo -Dnvtx3_dir=/usr/local/cuda/include || true)" \
    && cmake -S /src/opensplat -B /src/opensplat/build -GNinja \
        -DCMAKE_BUILD_TYPE=Release \
        -DGPU_RUNTIME="${OPENSPLAT_GPU}" \
        -DCMAKE_CUDA_ARCHITECTURES=61 \
        -DCMAKE_PREFIX_PATH=/opt/pytorch/torch \
        ${nvtx} \
    && if [ "${OPENSPLAT_GPU}" = CUDA ]; then grep -q 'rasterizer/gsplat/forward.cu' /src/opensplat/build/build.ninja; fi \
    && ninja -C /src/opensplat/build -j ${BUILD_JOBS} opensplat \
    && mkdir -p /opt/opensplat/bin \
    && cp /src/opensplat/build/opensplat /opt/opensplat/bin/opensplat \
    && strip /opt/opensplat/bin/opensplat \
    && rm -rf /opt/pytorch/torch/include /opt/pytorch/torch/share /src/opensplat/build

# ----------------------------------------------------------------------------
# gltfpack（meshoptimizer に同梱）
# ----------------------------------------------------------------------------
FROM cpp-build-base AS gltfpack-build
ARG MESHOPTIMIZER_VERSION=v1.3
RUN git clone --depth 1 --branch ${MESHOPTIMIZER_VERSION} https://github.com/zeux/meshoptimizer.git /src/meshoptimizer \
    && cmake -S /src/meshoptimizer -B /src/meshoptimizer/build -GNinja \
        -DCMAKE_BUILD_TYPE=Release -DMESHOPT_BUILD_GLTFPACK=ON \
    && ninja -C /src/meshoptimizer/build gltfpack \
    && mkdir -p /opt/gltfpack/bin \
    && cp /src/meshoptimizer/build/gltfpack /opt/gltfpack/bin/gltfpack \
    && strip /opt/gltfpack/bin/gltfpack

# ----------------------------------------------------------------------------
# splat-transform（Node.js 製の CLI）
# ----------------------------------------------------------------------------
FROM node:${NODE_VERSION}-trixie-slim AS node-tools
ARG SPLAT_TRANSFORM_VERSION=3.11.2
RUN npm install -g --omit=dev "@playcanvas/splat-transform@${SPLAT_TRANSFORM_VERSION}" \
    && npm cache clean --force

# ----------------------------------------------------------------------------
# 常駐の位置合わせ（server/internal/vps/vpsd.py）の Python。地図を読んだままにして、1 回ごとに COLMAP を起動しない
# ----------------------------------------------------------------------------
FROM debian:${DEBIAN_VERSION}-slim AS vpsd-build
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY server/internal/vps/requirements.txt /tmp/vpsd-requirements.txt
RUN python3 -m venv /opt/vpsd \
    && /opt/vpsd/bin/pip install --no-cache-dir -r /tmp/vpsd-requirements.txt \
    && /opt/vpsd/bin/python -c "import pycolmap, numpy, PIL; print('pycolmap', pycolmap.__version__)"

# ----------------------------------------------------------------------------
# 実行に要る共有ライブラリのパッケージを、ビルドした実行ファイルから割り出す
# ----------------------------------------------------------------------------
# 実行用イメージには -dev パッケージを入れない（数百 MB 増える）。かといって実行用のパッケージ名
# （libopencv-core410 など）を手で列挙すると、OS の版を上げるたびに名前が変わって壊れる。
# そこで、開発パッケージの入った環境で ldd を使い、各実行ファイルが読み込む .so がどのパッケージのものかを
# dpkg -S で引いて一覧にする。
FROM cpp-build-${WORKER_VARIANT} AS worker-libs
COPY --from=colmap-build /opt/colmap/bin/colmap /check/colmap
COPY --from=openmvs-build /opt/openmvs/run/ /check/
COPY --from=opensplat-build /opt/opensplat/bin/opensplat /check/opensplat
COPY --from=gltfpack-build /opt/gltfpack/bin/gltfpack /check/gltfpack
# CUDA 版: /usr/local/cuda のライブラリは apt のパッケージではないので、読み込まれるものだけを /cuda-runtime に写す
# （実行用イメージの /opt/cuda/lib に置く）。Toolkit を丸ごと入れると数 GB 増える。
# libtorch（CUDA 版は約 2.5GB）は COPY せずに bind で読むだけにする（層とビルドキャッシュに 3 つ目の写しを作らない）。
RUN --mount=type=bind,from=opensplat-build,source=/opt/pytorch,target=/opt/pytorch \
    set -eu; \
    export LD_LIBRARY_PATH=/opt/pytorch/torch/lib; \
    for f in /check/*; do ldd "$f"; done | awk '$3 ~ /^\// {print $3}' | sort -u > /tmp/worker-libs.txt; \
    grep -v -e '^/opt/' -e '^/usr/local/cuda' /tmp/worker-libs.txt \
      | xargs -r -n1 sh -c 'dpkg -S "$(readlink -f "$0")" 2>/dev/null || dpkg -S "$0"' \
      | cut -d: -f1 | sort -u > /worker-packages.txt; \
    mkdir -p /cuda-runtime; \
    grep '^/usr/local/cuda' /tmp/worker-libs.txt | xargs -r cp -L -t /cuda-runtime; \
    cat /worker-packages.txt; ls -l /cuda-runtime

# ----------------------------------------------------------------------------
# Web（Vite + React + TypeScript）
# ----------------------------------------------------------------------------
FROM node:${NODE_VERSION}-trixie-slim AS web-build
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ----------------------------------------------------------------------------
# Go（API とワーカーは同じバイナリ。ROLE で役割を選ぶ）
# ----------------------------------------------------------------------------
FROM golang:${GO_VERSION}-trixie AS server-build
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
# CGO_ENABLED=0: C ライブラリに依存しない単一バイナリにする（distroless の上でそのまま動く）。
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/scanner-server ./cmd/server \
    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/reconstruct ./cmd/reconstruct

# ============================================================================
# 最終イメージ: web
# ============================================================================
FROM ${NGINX_IMAGE} AS web
COPY deploy/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=web-build /src/web/dist /usr/share/nginx/html
# 追加の設定の置き場所（空。docker compose で /api の転送設定をここに差し込む）。
USER root
RUN mkdir -p /etc/nginx/extra
USER 101
# nginx-unprivileged は UID 101 で 8080 番を待ち受ける（root で動かない）。
EXPOSE 8080

# ============================================================================
# 最終イメージ: api
# ============================================================================
FROM ${DISTROLESS_IMAGE} AS api
COPY --from=server-build /out/scanner-server /app/scanner-server
# UID は worker と同じにする（同じ PVC のファイルを読み書きするため）。
USER 10001:10001
ENV ROLE=api \
    LISTEN_ADDR=:8080 \
    DATA_DIR=/data
EXPOSE 8080
ENTRYPOINT ["/app/scanner-server"]

# ============================================================================
# 最終イメージ: worker
# ============================================================================
FROM debian:${DEBIAN_VERSION}-slim AS worker-runtime-cpu

FROM worker-runtime-cpu AS worker-runtime-cuda
# NVIDIA のコンテナランタイムに、計算（libcuda）と nvidia-smi を差し込ませる。
ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility

FROM worker-runtime-${WORKER_VARIANT} AS worker
ARG WORKER_VARIANT
ENV DEBIAN_FRONTEND=noninteractive
COPY --from=worker-libs /worker-packages.txt /tmp/worker-packages.txt
RUN apt-get update \
    && xargs -a /tmp/worker-packages.txt apt-get install -y --no-install-recommends ca-certificates tini python3 \
    && rm -rf /var/lib/apt/lists/* /tmp/worker-packages.txt
COPY --from=colmap-build /opt/colmap/bin/colmap /usr/local/bin/colmap
COPY --from=openmvs-build /opt/openmvs/run/ /usr/local/bin/OpenMVS/
COPY --from=opensplat-build /opt/opensplat/bin/opensplat /usr/local/bin/opensplat
COPY --from=opensplat-build /opt/pytorch /opt/pytorch
COPY --from=worker-libs /cuda-runtime/ /opt/cuda/lib/
COPY --from=gltfpack-build /opt/gltfpack/bin/gltfpack /usr/local/bin/gltfpack
COPY --from=vpsd-build /opt/vpsd /opt/vpsd
COPY --from=node-tools /usr/local/bin/node /usr/local/bin/node
COPY --from=node-tools /usr/local/lib/node_modules/@playcanvas/splat-transform /usr/local/lib/node_modules/@playcanvas/splat-transform
# - libtorch と CUDA のライブラリ（CUDA 版だけ。CPU 版では空）の場所を動的リンカに教える（LD_LIBRARY_PATH に頼らない）。
# - splat-transform の実行ファイル名を package.json の bin から解決して PATH に置く。
# - 共有ライブラリが1つでも見つからなければビルド失敗にする（入れ忘れを実行時ではなくビルド時に見つける）。
RUN set -eu; \
    { echo /opt/pytorch/torch/lib; [ -d /opt/pytorch/torch.libs ] && echo /opt/pytorch/torch.libs; } > /etc/ld.so.conf.d/pytorch.conf; \
    echo /opt/cuda/lib > /etc/ld.so.conf.d/cuda.conf; \
    ldconfig; \
    bin_rel="$(node -e 'const b=require("/usr/local/lib/node_modules/@playcanvas/splat-transform/package.json").bin; console.log(typeof b==="string"?b:b["splat-transform"])')"; \
    ln -s "/usr/local/lib/node_modules/@playcanvas/splat-transform/${bin_rel}" /usr/local/bin/splat-transform; \
    chmod +x "/usr/local/lib/node_modules/@playcanvas/splat-transform/${bin_rel}"; \
    for b in /usr/local/bin/colmap /usr/local/bin/opensplat /usr/local/bin/gltfpack /usr/local/bin/node /usr/local/bin/OpenMVS/*; do \
        missing="$(ldd "$b" | awk -v variant="${WORKER_VARIANT}" '/not found/ && !(variant == "cuda" && $1 == "libcuda.so.1")')"; \
        if [ -n "$missing" ]; then \
            echo "共有ライブラリが不足しています: $b"; echo "$missing"; exit 1; \
        fi; \
    done; \
    colmap help >/dev/null; \
    if [ "${WORKER_VARIANT}" = cpu ]; then opensplat --version; fi; \
    splat-transform --version; \
    /opt/vpsd/bin/python -c "import pycolmap, numpy, PIL"; \
    /usr/local/bin/OpenMVS/DensifyPointCloud --help >/dev/null 2>&1 || true
RUN useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin scanner \
    && mkdir -p /data && chown -R scanner:scanner /data
COPY --from=server-build /out/scanner-server /out/reconstruct /app/
ENV ROLE=worker \
    WORKER_VARIANT=${WORKER_VARIANT} \
    LISTEN_ADDR=:8081 \
    DATA_DIR=/data \
    OPENMVS_DIR=/usr/local/bin/OpenMVS \
    VPS_PYTHON=/opt/vpsd/bin/python \
    PYTHONDONTWRITEBYTECODE=1 \
    # splat-transform が設定やキャッシュを書こうとしても読み取り専用のルートFSで困らないようにする。
    HOME=/tmp
USER 10001:10001
WORKDIR /app
EXPOSE 8081
VOLUME ["/data"]
# tini を PID 1 にする: Go が起動した COLMAP 等の子プロセスが孤児になっても回収（reap）され、SIGTERM も転送される。
ENTRYPOINT ["/usr/bin/tini", "--", "/app/scanner-server"]
