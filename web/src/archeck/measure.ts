// AR の検証で使う計算（three.js に依らない）。AR（WebXR）が測ったカメラの位置の時系列から、
// 「実際の動きとしてありえるか」を見る量を作る。
//
//   道のり      前に数えた所から水平に pathStepMeters 以上離れるたびに、その分を足す。手の揺れ・向きを変えたときの
//               カメラの小さな動き・AR の位置の細かいぶれは入らない。位置を見失っている間（emulatedPosition）は数えない
//   揺れ込み    毎フレームの動き（jitterMeters より大きいもの）をそのまま足した道のり。前はこれを道のりとしていたが、
//               AR の位置は 1 フレームごとに数 mm ぶれるので、立っているだけでも 30fps × 数 mm で 1 分に数 m 増える
//               （30cm しか動いていないのに 3m と出た）。道のりとの差が、揺れとぶれの分
//   高さの幅    部屋の中を歩くだけなら、ふつう 0.5m 程度に収まる（前の記録では 6m 上がっていた）
//   速さ        0.25 秒ごとの移動の速さ。歩く速さは 1.5m/s 程度まで
//   飛び        1 フレームで jumpMeters 以上動いた回数（歩いた動きではありえない）
//   区間        「始点」から「ここまで」の直線・水平・上下の距離。メジャーで測った距離と比べる
export type V3 = readonly [number, number, number];

/** 揺れ込みの道のりで、1 フレームでこれ以下の動きは数えない（メートル）。 */
const jitterMeters = 0.002;
/** 道のりは、前に数えた所から水平にこれだけ離れるたびに足す（メートル）。手の揺れ（数 cm）より大きく取る。 */
export const pathStepMeters = 0.1;
/** 1 フレームでこれ以上動いたら「飛び」と数える（メートル）。60fps で秒速 18m に当たる。 */
export const jumpMeters = 0.3;
/** 速さを測る間隔（ミリ秒）。 */
const speedWindowMs = 250;

const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const horizontalDist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[2] - b[2]);

/** カメラの位置の時系列から、道のり・高さの幅・速さ・飛びを数える。 */
export class PathMeter {
  /** 数え終わった道のり（前に数えた所まで）。 */
  private counted = 0;
  /** 揺れ込みの道のり（毎フレームの動きをそのまま足したもの、メートル）。 */
  rawLength = 0;
  /** 1 フレームで jumpMeters 以上動いた回数。 */
  jumps = 0;
  /** 0.25 秒ごとの速さの最大（m/s）。 */
  maxSpeed = 0;
  private minY = Infinity;
  private maxY = -Infinity;
  private last: V3 | null = null;
  /** 道のりを前に数えた所。 */
  private countedAt: V3 | null = null;
  private windowStart: { t: number; p: V3 } | null = null;

  /**
   * @param t         時刻（ミリ秒）
   * @param p         カメラの位置
   * @param tracking  位置が分かっている（見失っていない）
   */
  add(t: number, p: V3, tracking: boolean) {
    if (!tracking) {
      // 見失っている間の位置は推測なので数えない。見つけ直した直後の飛びも数えない。
      // 見失う前の最後の所までは数え終わったことにする。
      this.counted = this.length;
      this.last = null;
      this.countedAt = null;
      this.windowStart = null;
      return;
    }
    if (this.last) {
      const d = dist(this.last, p);
      if (d >= jumpMeters) this.jumps += 1;
      if (d > jitterMeters) this.rawLength += d;
    }
    this.last = p;
    if (!this.countedAt) {
      this.countedAt = p;
    } else {
      const h = horizontalDist(this.countedAt, p);
      if (h >= pathStepMeters) {
        this.counted += h;
        this.countedAt = p;
      }
    }
    this.minY = Math.min(this.minY, p[1]);
    this.maxY = Math.max(this.maxY, p[1]);
    if (!this.windowStart) {
      this.windowStart = { t, p };
    } else if (t - this.windowStart.t >= speedWindowMs) {
      const speed = dist(this.windowStart.p, p) / ((t - this.windowStart.t) / 1000);
      this.maxSpeed = Math.max(this.maxSpeed, speed);
      this.windowStart = { t, p };
    }
  }

  /**
   * 歩いた道のり（水平、メートル）。数え終わった分に、前に数えた所からいまの所までを足す
   * （止まったときに最後の 10cm 未満が抜けないように。この分は増え続けないので、ぶれは積もらない）。
   */
  get length(): number {
    return this.counted + (this.countedAt && this.last ? horizontalDist(this.countedAt, this.last) : 0);
  }

  /** 高さの幅（いちばん高い所 − いちばん低い所、メートル）。まだ無ければ 0。 */
  get heightRange(): number {
    return this.maxY >= this.minY ? this.maxY - this.minY : 0;
  }
}

/** フレームの間隔から、1 秒あたりのフレーム数と、詰まり（長い間）を数える。 */
export class FrameMeter {
  /** 100ms 以上空いた回数（全体）。 */
  longGaps = 0;
  private times: number[] = [];
  private gaps: { t: number; gap: number }[] = [];

  push(t: number) {
    const last = this.times[this.times.length - 1];
    if (last !== undefined) {
      const gap = t - last;
      if (gap >= 100) this.longGaps += 1;
      this.gaps.push({ t, gap });
    }
    this.times.push(t);
    while (this.times.length && this.times[0]! < t - 1000) this.times.shift();
    while (this.gaps.length && this.gaps[0]!.t < t - 5000) this.gaps.shift();
  }

  /** 直近 1 秒のフレーム数。 */
  get fps(): number {
    return Math.max(0, this.times.length - 1);
  }

  /** 直近 5 秒でいちばん長かったフレームの間（ミリ秒）。 */
  get worstGapMs(): number {
    return this.gaps.reduce((m, g) => Math.max(m, g.gap), 0);
  }
}

/** 「始点」から「ここまで」の区間。actual はメジャーで測った本当の距離（メートル）。 */
export interface Segment {
  actual: number;
  straight: number;
  horizontal: number;
  /** 上下の差（上が正）。 */
  vertical: number;
}

/** 区間を測る。y が上（WebXR の約束）。 */
export function segment(from: V3, to: V3, actual: number): Segment {
  const horizontal = Math.hypot(to[0] - from[0], to[2] - from[2]);
  return { actual, straight: dist(from, to), horizontal, vertical: to[1] - from[1] };
}

/**
 * 区間の誤差の説明。床を歩いて測る前提なので、水平の距離をメジャーの距離と比べる。
 * actual が 0（元の場所に戻った）なら、ずれそのもの（cm）を言う。
 */
export function describeSegment(s: Segment): string {
  if (s.actual <= 0) return `元の場所に戻って ${Math.round(s.horizontal * 100)} cm ずれ`;
  const pct = Math.round((s.horizontal / s.actual - 1) * 100);
  return `${s.actual} m 歩いて ${s.horizontal.toFixed(2)} m（${pct >= 0 ? '+' : ''}${pct}%）`;
}

/** 数を平均する（直近 n 個）。 */
export class RecentAverage {
  private values: number[] = [];
  constructor(private readonly n = 20) {}
  push(v: number) {
    this.values.push(v);
    if (this.values.length > this.n) this.values.shift();
  }
  get value(): number | null {
    return this.values.length ? this.values.reduce((a, b) => a + b, 0) / this.values.length : null;
  }
}
