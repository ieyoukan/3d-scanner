// 撮りながら作るのプレビューの投影。点群を「上の向き」を軸にゆっくり回し、少し上から見下ろして 2D に写す。
// WebGL を使わない（AR の画面の上にも重ねるので、もう 1 つ WebGL を動かさない）。
import type { LiveCloud } from './liveCloud';

type V3 = [number, number, number];

export interface ViewFrame {
  center: V3;
  /** 水平の 2 軸と上の向き（単位ベクトル）。 */
  e1: V3;
  e2: V3;
  up: V3;
  /** 画面の端に収める半径（中心からの距離の 85 パーセンタイル）。 */
  radius: number;
}

const dot = (a: V3, b: readonly number[], i = 0) => a[0] * b[i]! + a[1] * b[i + 1]! + a[2] * b[i + 2]!;
const norm = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** 点群から、見る中心と軸と大きさを決める。点が無ければ null。 */
export function viewFrame(cloud: LiveCloud): ViewFrame | null {
  const n = cloud.positions.length / 3;
  if (n === 0) return null;
  const up = norm(cloud.up);
  const ref: V3 = Math.abs(up[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const e1 = norm(cross(ref, up));
  const e2 = cross(up, e1);
  // 外れた点に引っ張られないよう、中心は軸ごとの中央値。
  const center: V3 = [0, 1, 2].map((k) => {
    const v = Array.from({ length: n }, (_, i) => cloud.positions[i * 3 + k]!).sort((a, b) => a - b);
    return v[n >> 1]!;
  }) as V3;
  const d = Array.from({ length: n }, (_, i) =>
    Math.hypot(...([0, 1, 2].map((k) => cloud.positions[i * 3 + k]! - center[k]!) as V3)),
  ).sort((a, b) => a - b);
  const radius = Math.max(1e-6, d[Math.min(n - 1, Math.floor(n * 0.85))]!);
  return { center, e1, e2, up, radius };
}

/**
 * 点 p（xyz の並びの i 番目）を、上の向きのまわりに yaw 回し、tilt だけ見下ろして写す。
 * 返すのは画面の座標（-1〜1 が端。y は下向き）。
 */
export function project(f: ViewFrame, points: ArrayLike<number>, i: number, yaw: number, tilt: number): [number, number] {
  const p: V3 = [points[i * 3]! - f.center[0], points[i * 3 + 1]! - f.center[1], points[i * 3 + 2]! - f.center[2]];
  const a = dot(f.e1, p);
  const b = dot(f.up, p);
  const c = dot(f.e2, p);
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x = a * cy - c * sy;
  const z = a * sy + c * cy;
  const y = b * Math.cos(tilt) - z * Math.sin(tilt);
  return [x / f.radius, -y / f.radius];
}
