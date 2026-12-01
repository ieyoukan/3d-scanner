import { describe, expect, it } from 'vitest';
import { describeSegment, FrameMeter, PathMeter, RecentAverage, segment } from './measure';

describe('PathMeter', () => {
  it('歩いた道のり・高さの幅・速さを数える', () => {
    const m = new PathMeter();
    // 1 秒で x 方向へ 1m（秒速 1m）、60fps。高さは 1mm ずつ上下する
    for (let i = 0; i <= 60; i++) m.add(i * (1000 / 60), [i / 60, 1.5 + (i % 2) * 0.001, 0], true);
    expect(m.length).toBeCloseTo(1, 2);
    expect(m.rawLength).toBeCloseTo(1, 2);
    expect(m.heightRange).toBeCloseTo(0.001, 6);
    expect(m.maxSpeed).toBeGreaterThan(0.9);
    expect(m.maxSpeed).toBeLessThan(1.1);
    expect(m.jumps).toBe(0);
  });

  it('立っているだけなら、位置の細かいぶれや手の揺れは道のりに入らない（揺れ込みには入る）', () => {
    const m = new PathMeter();
    // 30fps で 20 秒。位置が 1 フレームごとに ±3mm ぶれ、手が 2 秒周期で左右に ±4cm 揺れる
    for (let i = 0; i < 600; i++) {
      const t = i * (1000 / 30);
      const sway = 0.04 * Math.sin((2 * Math.PI * t) / 2000);
      const noise = i % 2 ? 0.003 : -0.003;
      m.add(t, [sway + noise, 1.5 + noise, noise], true);
    }
    // 前に数えた所（最初の所）からの残りの分（数 cm）だけ
    expect(m.length).toBeLessThan(0.05);
    // 前の数え方だと、30cm も動いていないのに何 m にもなる
    expect(m.rawLength).toBeGreaterThan(3);
  });

  it('上下の動きは道のりに入らず、高さの幅に出る', () => {
    const m = new PathMeter();
    for (let i = 0; i <= 30; i++) m.add(i * 33, [0, 1 + i / 60, 0], true); // 0.5m 上がる
    expect(m.length).toBe(0);
    expect(m.heightRange).toBeCloseTo(0.5, 6);
  });

  it('1 フレームで 30cm 以上の動きは飛びと数える。見失っている間と、見つけ直した直後は数えない', () => {
    const m = new PathMeter();
    m.add(0, [0, 0, 0], true);
    m.add(16, [1, 0, 0], true); // 飛び
    expect(m.jumps).toBe(1);
    m.add(32, [5, 0, 0], false); // 見失っている
    m.add(48, [9, 0, 0], true); // 見つけ直した: ここからまた数える
    expect(m.jumps).toBe(1);
    expect(m.length).toBeCloseTo(1, 6);
    m.add(64, [9.05, 0, 0], true);
    m.add(80, [0, 0, 0], false); // 見失う前の 5cm は残る
    m.add(96, [3, 0, 0], true);
    expect(m.length).toBeCloseTo(1.05, 6);
  });
});

describe('FrameMeter', () => {
  it('直近 1 秒のフレーム数と、直近 5 秒のいちばん長い間', () => {
    const f = new FrameMeter();
    for (let i = 0; i <= 30; i++) f.push(i * 33); // 30fps、最後は 990ms
    expect(f.fps).toBe(30);
    f.push(1200); // 210ms 空いた
    expect(f.longGaps).toBe(1);
    expect(f.worstGapMs).toBe(210);
    f.push(7000);
    f.push(7016);
    expect(f.worstGapMs).toBe(5800); // 6 秒前の詰まりは忘れ、いまの間（5800ms）だけ
  });
});

describe('segment', () => {
  it('水平の距離をメジャーの距離と比べる', () => {
    const s = segment([0, 1.5, 0], [0.6, 1.6, 0.8], 1);
    expect(s.horizontal).toBeCloseTo(1, 9);
    expect(s.vertical).toBeCloseTo(0.1, 9);
    expect(describeSegment(s)).toBe('1 m 歩いて 1.00 m（+0%）');
    expect(describeSegment(segment([0, 0, 0], [0.94, 0, 0], 1))).toBe('1 m 歩いて 0.94 m（-6%）');
    expect(describeSegment(segment([0, 0, 0], [0.03, 0, 0.04], 0))).toBe('元の場所に戻って 5 cm ずれ');
  });
});

describe('RecentAverage', () => {
  it('直近 n 個の平均', () => {
    const a = new RecentAverage(2);
    expect(a.value).toBeNull();
    a.push(1);
    a.push(3);
    a.push(5);
    expect(a.value).toBe(4);
  });
});
