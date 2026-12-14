#!/bin/sh
# CUDA Toolkit の必要な部品だけを、NVIDIA の redist（部品ごとの tar）から入れる。
#
#   install-cuda.sh <版> <redistrib の json の sha256> <入れる先> <部品>...
#   例: install-cuda.sh 12.9.2 236b05… /usr/local/cuda cuda_nvcc cuda_cudart libcurand
#
# なぜ apt でなく redist なのか:
#   - Pascal（GTX 1060、sm_61）を扱えるのは CUDA 12.x まで（13 で外れた）。NVIDIA の Debian 13 用リポジトリには 13.x しかない。
#   - Debian 12 用のリポジトリの鍵は SHA1 の署名で束ねられていて、Debian 13 の apt（sqv）が拒否する。
#   - Debian 13 自身の nvidia-cuda-toolkit は 12.4 で、ホストのコンパイラに GCC 13 を要る。Debian の他のライブラリ
#     （Ceres・OpenCV）は GCC 14 でビルドされているので、libstdc++ の版が食い違ってリンクできなかった。
#     12.8 以降は GCC 14 に対応しているので、OS の標準のコンパイラのまま CUDA を使える。
#
# 確かめ方: 版ごとの redistrib_<版>.json の sha256 を Dockerfile に固定し、その json に書かれた各部品の sha256 で
# ダウンロードした tar を確かめる（json から部品まで、固定した値で鎖になる）。
set -eu

if [ "$#" -lt 4 ]; then
    echo "使い方: $0 <版> <redistrib の json の sha256> <入れる先> <部品>..." >&2
    exit 2
fi
version="$1"
manifest_sha256="$2"
prefix="$3"
shift 3

case "$(uname -m)" in
    x86_64) platform=linux-x86_64 ;;
    *) echo "CUDA の redist は linux-x86_64 だけを扱う（今は $(uname -m)）" >&2; exit 1 ;;
esac

base=https://developer.download.nvidia.com/compute/cuda/redist
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

curl --fail --silent --show-error --location --retry 3 -o "$work/redistrib.json" "$base/redistrib_${version}.json"
echo "${manifest_sha256}  $work/redistrib.json" | sha256sum -c -

mkdir -p "$prefix"
for component in "$@"; do
    entry="$(python3 -I -c '
import json, sys
manifest = json.load(open(sys.argv[1]))
entry = manifest[sys.argv[2]][sys.argv[3]]
print(entry["relative_path"], entry["sha256"])
' "$work/redistrib.json" "$component" "$platform")"
    path="${entry% *}"
    sha256="${entry#* }"
    curl --fail --silent --show-error --location --retry 3 -o "$work/archive.tar.xz" "$base/$path"
    echo "${sha256}  $work/archive.tar.xz" | sha256sum -c -
    tar -xJf "$work/archive.tar.xz" -C "$prefix" --strip-components=1
    rm "$work/archive.tar.xz"
    echo "入れた: $component（$path）"
done

# Debian 13 の glibc 2.41 は sinpi・cospi（と f 版）を noexcept で宣言する。CUDA 12.9 の math_functions.h の宣言には
# noexcept が無く、nvcc が「例外指定が食い違う」で止まる（CUDA 13 で直った）。宣言に noexcept (true) を足す。
# この宣言は C++ で nvcc のときだけ読まれる範囲（#if defined(__cplusplus) && defined(__CUDACC__)）にある。
header="$prefix/include/crt/math_functions.h"
if [ -f "$header" ] && grep -qs 'sinpi' /usr/include/x86_64-linux-gnu/bits/mathcalls.h; then
    sed -i -E 's/^(extern __DEVICE_FUNCTIONS_DECL__ __device_builtin__ (double|float) +(sinpi|sinpif|cospi|cospif)\((double|float) x\));$/\1 noexcept (true);/' "$header"
    patched="$(grep -cE '(sinpi|sinpif|cospi|cospif)\((double|float) x\) noexcept \(true\);$' "$header" || true)"
    if [ "$patched" -ne 4 ]; then
        echo "math_functions.h の sinpi・cospi の宣言を $patched か所しか直せなかった（4 か所のはず）。CUDA の版を変えたら確かめ直す" >&2
        exit 1
    fi
    echo "math_functions.h の sinpi・cospi の宣言に noexcept を足した（glibc 2.41 以降）"
fi

# redist の tar は lib/ に置く。nvcc の既定（nvcc.profile）と CMake の FindCUDAToolkit は lib64/ も探すので、両方で見つかるようにする。
if [ -d "$prefix/lib" ] && [ ! -e "$prefix/lib64" ]; then
    ln -s lib "$prefix/lib64"
fi
# 説明とサンプルは要らない（LICENSE は残す）。
rm -rf "$prefix/README" "$prefix/doc" "$prefix/samples"
