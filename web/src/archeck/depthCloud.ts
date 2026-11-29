// 深度（WebXR の depth-sensing）から点を積む（リアルタイムに形を作る方式の 1 つ目。サーバーを使わない）。
//
//   1. 深度の画像（ARCore で 160×90 ほど）を格子状に間引いて読む（getDepthInMeters(u, v)。u, v は視点の画面の
//      0〜1、左上が原点。値はカメラの前方向の距離＝z の深さ）
//   2. 投影行列で視点の座標に起こし（unprojectDepth）、そのフレームのカメラの姿勢で世界（AR の座標）に移す
//   3. voxelMeters の格子にまとめる（同じ升目には 1 点だけ。VoxelCloud）
//
// AR の位置が正しければ、歩き回っても同じ物は同じ所に積もる。ずれていれば二重・にじみになる。
export type V3 = [number, number, number];

/**
 * 視点の画面の位置（u, v は 0〜1、左上が原点）と z の深さ（メートル）から、視点の座標の点（-z が前）を求める。
 * 投影行列 p（列優先）から: x_ndc = P0·X/Z − P8、y_ndc = P5·Y/Z − P9（Y は上、Z = 深さ）。
 */
export function unprojectDepth(u: number, v: number, depth: number, p: ArrayLike<number>): V3 {
  const xNdc = 2 * u - 1;
  const yNdc = 1 - 2 * v;
  const x = ((xNdc + p[8]!) / p[0]!) * depth;
  const y = ((yNdc + p[9]!) / p[5]!) * depth;
  return [x, y, -depth];
}

/** 列優先の 4×4 行列 m で点を移す。 */
export function transformPoint(m: ArrayLike<number>, q: V3): V3 {
  const [x, y, z] = q;
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
  ];
}

/** 点を格子にまとめて積む。同じ升目には最初の 1 点だけ置く。capacity を超えたら積まない。 */
export class VoxelCloud {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  count = 0;
  private readonly seen = new Set<string>();

  constructor(
    readonly voxelMeters = 0.02,
    readonly capacity = 200_000,
  ) {
    this.positions = new Float32Array(capacity * 3);
    this.colors = new Float32Array(capacity * 3);
  }

  /** 点を足す。新しい升目なら true。色は 0〜1 の RGB。 */
  add(p: V3, color: V3): boolean {
    if (this.count >= this.capacity) return false;
    const s = this.voxelMeters;
    const key = `${Math.floor(p[0] / s)},${Math.floor(p[1] / s)},${Math.floor(p[2] / s)}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.positions.set(p, this.count * 3);
    this.colors.set(color, this.count * 3);
    this.count += 1;
    return true;
  }

  clear() {
    this.seen.clear();
    this.count = 0;
  }

  get full(): boolean {
    return this.count >= this.capacity;
  }
}

/** 高さ（y）で色を付ける（低い所は青、高い所は琥珀色）。奥行きが分かりやすいように。 */
export function heightColor(y: number, low: number, high: number): V3 {
  const t = Math.min(1, Math.max(0, (y - low) / Math.max(0.01, high - low)));
  return [0.35 + 0.6 * t, 0.55 + 0.1 * t, 0.95 - 0.7 * t];
}

/** 深度の画像から読む位置（0〜1）。端は精度が落ちるので、内側の 90% を step × step の格子で読む。 */
export function sampleGrid(step: number): [number, number][] {
  const out: [number, number][] = [];
  for (let j = 0; j < step; j++) {
    for (let i = 0; i < step; i++) {
      out.push([0.05 + (0.9 * (i + 0.5)) / step, 0.05 + (0.9 * (j + 0.5)) / step]);
    }
  }
  return out;
}
