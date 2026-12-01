"""撮りながら作る（ライブの SfM）。ワーカー（Go）が起動し、標準入力と標準出力で 1 行 1 件の JSON をやり取りする。

撮影中に届いた写真を、そのたびに地図へ足していく（リアルタイムに形を作る方式の 2 つ目。サーバーで動く）:

  (1) 特徴抽出   まだ DB に無い写真だけ（pycolmap.extract_features）。1 回のライブは同じ端末なので、カメラは 1 つ
  (2) 照合       新しい写真と、撮った順で直前の NEIGHBORS 枚、それより前を LOOP_STEP 枚おきに LOOP_MAX 枚まで
                 （撮影は順に進むので、近い順だけでほぼ足りる。少し前の写真とも組むのは、一周して戻ったときのため）
  (3) SfM        前回の地図があればそこから続ける（incremental_mapping の input_path）。前回までの写真の位置は
                 動かさず、新しい写真の分だけ解く（撮影に追いつくため。update の options を参照）
  (4) 書き出し   点（最大 maxPoints 点）とカメラの位置を points.bin に書く。画面はこれを読んで描く

作業場所（dir）:
  images/      届いた写真（frame_0001.jpg ...。撮った順に名前が付く）
  database.db  COLMAP の DB
  model/       いまの地図（sparse）
  points.bin   画面に渡す点群（形は write_points を参照）

入力（1 行）: {"id": 1, "cmd": "update", "dir": "...", "maxImageSize": 1600, "maxPoints": 30000}
出力（1 行）: {"id": 1, "ok": true, "images": 12, "registered": 10, "points": 4821, "version": 3,
              "timings": {"extract": .., "match": .., "map": .., "write": ..}}
起動したら {"ready": true, "pycolmap": "<版>"} を 1 行書く。
"""

import json
import os
import shutil
import struct
import sys
import time

import numpy as np
import pycolmap

NEIGHBORS = 8
LOOP_STEP = 4
LOOP_MAX = 6
IMAGE_EXTS = (".jpg", ".jpeg", ".png")


def image_names(images_dir):
    return sorted(n for n in os.listdir(images_dir) if n.lower().endswith(IMAGE_EXTS))


def known_images(db_path):
    if not os.path.exists(db_path):
        return {}, None
    db = pycolmap.Database.open(db_path)
    try:
        images = {img.name: img.image_id for img in db.read_all_images()}
        cameras = db.read_all_cameras()
        return images, (cameras[0].camera_id if cameras else None)
    finally:
        db.close()


def pairs_for(names, new):
    """新しい写真ごとに組む相手（撮った順で直前と、少し前をとびとびに）。"""
    index = {n: i for i, n in enumerate(names)}
    out = set()
    for n in new:
        i = index[n]
        for j in range(max(0, i - NEIGHBORS), i):
            out.add((names[j], n))
        older = list(range(i - NEIGHBORS - 1, -1, -LOOP_STEP))[:LOOP_MAX]
        for j in older:
            out.add((names[j], n))
        # 後から届いた写真と組む（届く順と名前の順は同じなので、ふつうは無い）。
        for j in range(i + 1, min(len(names), i + 1 + NEIGHBORS)):
            if names[j] not in new:
                out.add((n, names[j]))
    return sorted(out)


def read_version(dir_):
    try:
        with open(os.path.join(dir_, "version")) as f:
            return int(f.read().strip() or 0)
    except (OSError, ValueError):
        return 0


def write_points(dir_, rec, max_points, version):
    """points.bin を書く（一時ファイルに書いてから名前を変える。読み手が途中のものを読まないように）。

    形（リトルエンディアン）:
      "LIVE" 4 バイト、版 uint32、点の数 N uint32、カメラの数 M uint32、
      上の向き float32×3、
      点の位置 float32×3×N、点の色 uint8×3×N、カメラの位置 float32×3×M
    """
    pts = list(rec.points3D.values())
    if len(pts) > max_points:
        step = len(pts) / max_points
        pts = [pts[int(i * step)] for i in range(max_points)]
    xyz = np.array([p.xyz for p in pts], dtype=np.float32).reshape(-1, 3)
    rgb = np.array([p.color for p in pts], dtype=np.uint8).reshape(-1, 3)
    centers, downs = [], []
    for img in rec.images.values():
        if not img.has_pose:
            continue
        centers.append(img.projection_center())
        rot = np.asarray(img.cam_from_world().rotation.matrix())
        downs.append(rot[1])
    cams = np.array(centers, dtype=np.float32).reshape(-1, 3)
    up = -np.mean(np.array(downs), axis=0) if downs else np.array([0, -1, 0])
    up = (up / (np.linalg.norm(up) or 1)).astype(np.float32)
    tmp = os.path.join(dir_, "points.bin.tmp")
    with open(tmp, "wb") as f:
        f.write(b"LIVE")
        f.write(struct.pack("<III", version, len(xyz), len(cams)))
        f.write(up.tobytes())
        f.write(xyz.tobytes())
        f.write(rgb.tobytes())
        f.write(cams.tobytes())
    os.replace(tmp, os.path.join(dir_, "points.bin"))
    with open(os.path.join(dir_, "version.tmp"), "w") as f:
        f.write(str(version))
    os.replace(os.path.join(dir_, "version.tmp"), os.path.join(dir_, "version"))
    return len(xyz)


def update(req):
    dir_ = req["dir"]
    images_dir = os.path.join(dir_, "images")
    db_path = os.path.join(dir_, "database.db")
    model_dir = os.path.join(dir_, "model")
    timings = {}
    names = image_names(images_dir)
    known, camera_id = known_images(db_path)
    new = [n for n in names if n not in known]

    t = time.perf_counter()
    if new:
        reader = pycolmap.ImageReaderOptions()
        reader.camera_model = "SIMPLE_RADIAL"
        if camera_id is not None:
            reader.existing_camera_id = camera_id
        extraction = pycolmap.FeatureExtractionOptions()
        extraction.max_image_size = int(req.get("maxImageSize") or 1600)
        extraction.num_threads = int(os.environ.get("LIVEMAP_THREADS", "-1"))
        pycolmap.extract_features(db_path, images_dir, image_names=new, camera_mode=pycolmap.CameraMode.SINGLE,
                                  reader_options=reader, extraction_options=extraction, device=pycolmap.Device.cpu)
    timings["extract"] = round(time.perf_counter() - t, 3)

    t = time.perf_counter()
    pairs = pairs_for(names, set(new))
    if pairs:
        pairs_path = os.path.join(dir_, "pairs.txt")
        with open(pairs_path, "w") as f:
            f.writelines(f"{a} {b}\n" for a, b in pairs)
        pairing = pycolmap.ImportedPairingOptions()
        pairing.match_list_path = pairs_path
        matching = pycolmap.FeatureMatchingOptions()
        matching.num_threads = int(os.environ.get("LIVEMAP_THREADS", "-1"))
        pycolmap.match_image_pairs(db_path, matching_options=matching, pairing_options=pairing, device=pycolmap.Device.cpu)
    timings["match"] = round(time.perf_counter() - t, 3)

    out = {"ok": True, "images": len(names), "registered": 0, "points": 0, "version": read_version(dir_),
           "pairs": len(pairs), "timings": timings}
    if len(names) < 2 or not new:
        return out

    t = time.perf_counter()
    options = pycolmap.IncrementalPipelineOptions()
    options.num_threads = int(os.environ.get("LIVEMAP_THREADS", "-1"))
    # 最初の 2 枚を探す手間を減らす（少ない枚数のうちから形を出したい）。
    options.min_model_size = 3
    # 撮影に追いつくための軽い設定（プレビューなので、ふだんの SfM ほど詰めない）。
    #   fix_existing_frames  前の回までに地図に入った写真の位置は動かさない。バンドル調整が新しい写真の分だけになる
    #   max_refinements 1    バンドル調整の後の「外れを除いてもう一度」を 1 回まで
    #   multiple_models off  つながらない写真で別の地図を作り始めない（作っても使わない）
    # 手元（Mac）で 40 枚を 4 枚ずつ足すと、SfM の 1 回の最長が 11.7 秒 → 0.7 秒、合計 38.9 秒 → 20.9 秒。
    # 地図に入った写真は 27 枚で変わらない。
    options.fix_existing_frames = True
    options.ba_global_max_refinements = 1
    options.ba_local_max_refinements = 1
    options.ba_global_max_num_iterations = 25
    options.multiple_models = False
    work = os.path.join(dir_, "mapping")
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    has_model = os.path.exists(os.path.join(model_dir, "images.bin"))
    recs = pycolmap.incremental_mapping(db_path, images_dir, work, options, input_path=model_dir if has_model else "")
    timings["map"] = round(time.perf_counter() - t, 3)
    if not recs:
        return out
    rec = max(recs.values(), key=lambda r: r.num_reg_images())

    t = time.perf_counter()
    tmp_model = model_dir + ".tmp"
    shutil.rmtree(tmp_model, ignore_errors=True)
    os.makedirs(tmp_model)
    rec.write(tmp_model)
    shutil.rmtree(model_dir, ignore_errors=True)
    os.replace(tmp_model, model_dir)
    shutil.rmtree(work, ignore_errors=True)
    version = out["version"] + 1
    n = write_points(dir_, rec, int(req.get("maxPoints") or 30000), version)
    timings["write"] = round(time.perf_counter() - t, 3)
    out.update({"registered": rec.num_reg_images(), "points": len(rec.points3D), "sent": n, "version": version})
    return out


def main():
    sys.stdout.write(json.dumps({"ready": True, "pycolmap": pycolmap.__version__}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            if req.get("cmd") != "update":
                raise ValueError(f"知らない命令です: {req.get('cmd')}")
            res = update(req)
        except Exception as err:  # 1 件の失敗で常駐をやめない
            res = {"ok": False, "error": f"{type(err).__name__}: {err}"}
        res["id"] = rid
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
