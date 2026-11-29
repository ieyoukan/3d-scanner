"""常駐の位置合わせ（VPS）。ワーカー（Go）が起動し、標準入力と標準出力で 1 行 1 件の JSON をやり取りする。

COLMAP の CLI でする位置合わせ（vps.go）は、1 回ごとにコマンドを起動し、地図の DB を複製し、
地図の写真ごとに特徴点の索引を作り直す。そのため照合する組の数によらず約 5 秒かかる。
ここでは地図（写真ごとの特徴点のうち 3D 点に対応づいたものと、その 3D 点）をメモリに置いたままにし、
写真 1 枚ぶんだけを処理する:

  (1) 特徴抽出   pycolmap（COLMAP 4.2.1 と同じ実装）の SIFT。地図を作ったときと同じ設定（既定・長辺 1600）
  (2) 照合       写真の特徴点と、地図の写真ごとの「3D 点に対応づいた特徴点」を内積で突き合わせる（numpy）。
                 COLMAP と同じく、角度の距離が max_distance 以下・比の判定（max_ratio）・相互に一番（cross check）
  (3) 姿勢       2D-3D の対応から、pycolmap.estimate_and_refine_absolute_pose（LO-RANSAC＋非線形の詰め）

入力（1 行）:
  {"id": 1, "model": "<sparse/0>", "database": "<database.db>", "image": "<写真>",
   "near": {"position": [x,y,z], "forward": [x,y,z]} | null,
   "camera": {"fx":..,"fy":..,"cx":..,"cy":..} | null,     # 写真の画角が分かっていれば（AR のカメラ）
   "maxImages": 60, "nearImages": 6, "maxImageSize": 1600, "minInliers": 30, "exclude": ["frame_0010.jpg"]}
出力（1 行）:
  {"id": 1, "ok": true, "localized": true, "position": [...], "forward": [...], "down": [...],
   "camera": {"width":..,"height":..,"fx":..,"fy":..,"cx":..,"cy":..}, "matches": 512, "comparedImages": 6,
   "mapImages": 66, "timings": {"load": .., "extract": .., "match": .., "pose": ..},
   "cameraSource": "given|map|estimated", "cameraTried": {"given": 480, "map": 512}}
  失敗したら {"id": 1, "ok": false, "error": "..."}

起動したら {"ready": true, "pycolmap": "<版>"} を 1 行書く。
"""

import json
import math
import os
import sys
import time

import numpy as np
import pycolmap
from PIL import Image

MAX_DISTANCE = 0.7  # COLMAP の SiftMatching.max_distance（ラジアン）
MAX_RATIO = 0.8  # COLMAP の SiftMatching.max_ratio
MAX_CACHED_MAPS = 2


def unit(v):
    v = np.asarray(v, dtype=np.float64)
    n = np.linalg.norm(v)
    return v / n if n > 0 else None


class MapData:
    """地図 1 つぶん。写真ごとに、3D 点に対応づいた特徴点の記述子（単位ベクトル）とその 3D 点を持つ。"""

    def __init__(self, model_dir, db_path, exclude):
        rec = pycolmap.Reconstruction(model_dir)
        self.cameras = list(rec.cameras.values())
        self.images = []  # (name, center, forward, desc[n,128] float32, xyz[n,3] float64, point_ids[n])
        db = pycolmap.Database.open(db_path)
        try:
            for image_id, image in rec.images.items():
                if not image.has_pose or image.name in exclude:
                    continue
                idx = []
                pids = []
                for i, p in enumerate(image.points2D):
                    if p.has_point3D():
                        idx.append(i)
                        pids.append(p.point3D_id)
                if not idx:
                    continue
                desc = db.read_descriptors(image_id).data[np.asarray(idx)].astype(np.float32)
                desc /= np.maximum(np.linalg.norm(desc, axis=1, keepdims=True), 1e-9)
                xyz = np.array([rec.points3D[pid].xyz for pid in pids], dtype=np.float64)
                center = np.asarray(image.projection_center(), dtype=np.float64)
                forward = np.asarray(image.viewing_direction(), dtype=np.float64)
                self.images.append((image.name, center, forward, desc, xyz, np.asarray(pids)))
        finally:
            db.close()
        self.images.sort(key=lambda im: im[0])

    def sample(self, n):
        """地図全体から等間隔に n 枚（vps.go の samplePairs と同じ考え方）。"""
        if n <= 0 or len(self.images) <= n:
            return list(self.images)
        return [self.images[i * len(self.images) // n] for i in range(n)]

    def nearest(self, near, n):
        """手がかりの近くで、手がかりの向きに近い向きの写真を n 枚（vps.go の nearestPairs と同じ測り方）。"""
        if n <= 0 or len(self.images) <= n:
            return list(self.images)
        pos = np.asarray(near["position"], dtype=np.float64)
        fwd = unit(near.get("forward") or [0, 0, 0])
        dists = np.array([np.linalg.norm(im[1] - pos) for im in self.images])
        spread = float(np.median(dists)) or 1.0
        scores = dists / spread
        if fwd is not None:
            for i, im in enumerate(self.images):
                f = unit(im[2])
                if f is not None:
                    scores[i] += math.acos(max(-1.0, min(1.0, float(f @ fwd))))
        order = np.argsort(scores, kind="stable")[:n]
        return [self.images[i] for i in sorted(order)]


_maps = {}  # key -> MapData（新しく使ったものを後ろに）


def load_map(model_dir, db_path, exclude):
    st = os.stat(os.path.join(model_dir, "images.bin"))
    key = (model_dir, st.st_mtime_ns, st.st_size, tuple(sorted(exclude)))
    if key in _maps:
        m = _maps.pop(key)
        _maps[key] = m
        return m, False
    m = MapData(model_dir, db_path, set(exclude))
    _maps[key] = m
    while len(_maps) > MAX_CACHED_MAPS:
        _maps.pop(next(iter(_maps)))
    return m, True


_extractors = {}


def extractor(max_image_size):
    if max_image_size not in _extractors:
        opts = pycolmap.FeatureExtractionOptions()
        opts.max_image_size = max_image_size
        opts.num_threads = int(os.environ.get("VPSD_THREADS", "-1"))
        _extractors[max_image_size] = pycolmap.FeatureExtractor.create(opts, pycolmap.Device.cpu)
    return _extractors[max_image_size]


def extract(path, max_image_size):
    """写真の SIFT。長辺を max_image_size に縮めて抽出し、特徴点の座標は元の寸法に戻す（COLMAP と同じ）。"""
    img = Image.open(path)
    img.load()
    width, height = img.size
    gray = img.convert("L")
    scale = 1.0
    if max(width, height) > max_image_size:
        scale = max_image_size / max(width, height)
        gray = gray.resize((round(width * scale), round(height * scale)), Image.BILINEAR)
    sw, sh = gray.size
    keypoints, descriptors = extractor(max_image_size).extract_from_uint8_array(np.asarray(gray, dtype=np.uint8))
    xy = np.array([[k.x, k.y] for k in keypoints], dtype=np.float64).reshape(-1, 2)
    xy[:, 0] *= width / sw
    xy[:, 1] *= height / sh
    desc = descriptors.data.astype(np.float32)
    desc /= np.maximum(np.linalg.norm(desc, axis=1, keepdims=True), 1e-9)
    return width, height, xy, desc


def match(query, mapdesc):
    """COLMAP の SIFT 照合と同じ判定で、写真の特徴点 i と地図の特徴点 j の組を返す。

    行（写真の特徴点）ごとの一番は argmax、相互に一番かは「その値が列の最大値と同じか」で見る
    （列ごとの argmax はメモリを飛び飛びに読むので遅い。手元で 1 枚 31ms → 列の max は 1ms）。
    2 番目は相互に一番だった行だけで探す。地図 60 枚で 3.1 秒 → 0.6 秒、組は以前の書き方と同じ。
    """
    if len(query) < 2 or len(mapdesc) < 2:
        return np.zeros(0, dtype=np.int64), np.zeros(0, dtype=np.int64)
    sim = query @ mapdesc.T  # 内積（単位ベクトルどうしなので cos）
    rows = np.arange(len(query))
    best = sim.argmax(axis=1)
    best_sim = sim[rows, best]
    mutual = best_sim >= sim.max(axis=0)[best]
    r, b, bs = rows[mutual], best[mutual], best_sim[mutual]
    # 同じ地図の特徴点がいちばん近い行が複数あれば（同点）、最初の行だけ（列の argmax と同じ）。
    _, first = np.unique(b, return_index=True)
    first.sort()
    r, b, bs = r[first], b[first], bs[first]
    sub = sim[r]
    sub[np.arange(len(r)), b] = -2.0
    second = sub.max(axis=1) if len(r) else np.zeros(0, dtype=sim.dtype)
    d1 = np.arccos(np.clip(bs, -1, 1))
    d2 = np.arccos(np.clip(second, -1, 1))
    ok = (d1 <= MAX_DISTANCE) & (d1 < MAX_RATIO * d2)
    return r[ok], b[ok]


def query_cameras(req, width, height, mapdata):
    """写真のカメラの候補（名前、カメラ、焦点距離を推定するか）を、優先する順に返す。

      map        地図のカメラ（寸法が同じなら同じ端末。SfM で歪みまで求めてあるので、いちばん確か）
      given      渡された画角（AR の投影行列から求めたもの。歪みは入っていない）
      estimated  焦点距離も推定する（地図のカメラが使えないとき。渡された画角が合っていないときの備え）
    投影行列とカメラ画像の対応は端末やブラウザで違いうるので、渡された画角だけを信じず、候補ごとに解いて比べる。
    手元の評価では、正しい画角でも歪みが無い分だけ位置が 0.06 ずれ（地図のカメラは 0.01）、一致の数は同じだった。
    """
    out = []
    for cam in mapdata.cameras:
        if cam.width == width and cam.height == height:
            out.append(("map", cam, False))
            break
    c = req.get("camera")
    if c:
        cam = pycolmap.Camera.create_from_model_name(0, "PINHOLE", 1.0, width, height)
        cam.params = [c["fx"], c["fy"], c["cx"], c["cy"]]
        out.append(("given", cam, False))
    if not out or out[0][0] != "map":
        f = 1.2 * max(width, height)
        out.append(("estimated", pycolmap.Camera.create_from_model_name(0, "SIMPLE_PINHOLE", f, width, height), True))
    return out


# 優先の低い候補は、一致がこの割合より多いときだけ採る。
PREFER_MARGIN = 1.05


def solve_pose(pts2d, pts3d, cam, estimate_focal):
    est = pycolmap.AbsolutePoseEstimationOptions()
    est.estimate_focal_length = estimate_focal
    ref = pycolmap.AbsolutePoseRefinementOptions()
    ref.refine_focal_length = estimate_focal
    ref.refine_extra_params = False
    return pycolmap.estimate_and_refine_absolute_pose(pts2d, pts3d, cam, est, ref)


def intrinsics(cam):
    p = list(cam.params)
    if cam.model_name.startswith("SIMPLE"):
        fx = fy = p[0]
        cx, cy = p[1], p[2]
    else:
        fx, fy, cx, cy = p[0], p[1], p[2], p[3]
    return {"width": cam.width, "height": cam.height, "fx": fx, "fy": fy, "cx": cx, "cy": cy}


def localize(req):
    timings = {}
    t = time.perf_counter()
    mapdata, loaded = load_map(req["model"], req["database"], req.get("exclude") or [])
    timings["load"] = round(time.perf_counter() - t, 3) if loaded else 0.0

    t = time.perf_counter()
    width, height, xy, desc = extract(req["image"], int(req.get("maxImageSize") or 1600))
    timings["extract"] = round(time.perf_counter() - t, 3)

    near = req.get("near")
    images = mapdata.nearest(near, int(req.get("nearImages") or 6)) if near else mapdata.sample(int(req.get("maxImages") or 60))
    t = time.perf_counter()
    pts2d, pts3d, seen = [], [], set()
    for _, _, _, mdesc, xyz, pids in images:
        qi, mj = match(desc, mdesc)
        for i, j in zip(qi.tolist(), mj.tolist()):
            k = (i, int(pids[j]))
            if k in seen:
                continue
            seen.add(k)
            pts2d.append(xy[i])
            pts3d.append(xyz[j])
    timings["match"] = round(time.perf_counter() - t, 3)

    out = {"ok": True, "localized": False, "matches": 0, "comparedImages": len(images), "mapImages": len(mapdata.images),
           "features": int(len(desc)), "correspondences": len(pts2d), "timings": timings}
    min_inliers = int(req.get("minInliers") or 30)
    if len(pts2d) < max(4, min_inliers):
        return out

    t = time.perf_counter()
    p2 = np.asarray(pts2d, dtype=np.float64)
    p3 = np.asarray(pts3d, dtype=np.float64)
    best = None  # (inliers, source, cam, result)
    tried = {}
    for source, cam, estimate_focal in query_cameras(req, width, height, mapdata):
        result = solve_pose(p2, p3, cam, estimate_focal)
        inliers = int(result["num_inliers"]) if result else 0
        tried[source] = inliers
        if result and (best is None or inliers > best[0] * PREFER_MARGIN):
            best = (inliers, source, cam, result)
    timings["pose"] = round(time.perf_counter() - t, 3)
    out["cameraTried"] = tried
    if best is None or best[0] < min_inliers:
        out["matches"] = best[0] if best else 0
        return out
    _, source, cam, result = best
    out["cameraSource"] = source

    cam_from_world = result["cam_from_world"]
    rot = np.asarray(cam_from_world.rotation.matrix(), dtype=np.float64)
    center = -rot.T @ np.asarray(cam_from_world.translation, dtype=np.float64)
    out.update({
        "localized": True,
        "position": center.tolist(),
        "forward": rot[2].tolist(),
        "down": rot[1].tolist(),
        "camera": intrinsics(cam),
        "matches": int(result["num_inliers"]),
    })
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
            res = localize(req)
        except Exception as err:  # 1 件の失敗で常駐をやめない
            res = {"ok": False, "error": f"{type(err).__name__}: {err}"}
        res["id"] = rid
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
