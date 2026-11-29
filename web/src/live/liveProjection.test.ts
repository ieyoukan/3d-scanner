import { describe, expect, it } from 'vitest';
import type { LiveCloud } from './liveCloud';
import { project, viewFrame } from './liveProjection';

const cloud = (pts: number[][], up: [number, number, number] = [0, 1, 0]): LiveCloud => ({
  version: 1,
  positions: new Float32Array(pts.flat()),
  colors: new Uint8Array(pts.length * 3),
  cameras: new Float32Array(),
  up,
});

describe('viewFrame と project', () => {
  it('中心は中央値（外れた点に引っ張られない）。上の点は画面の上に写る', () => {
    const c = cloud([[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [100, 0, 0]]);
    const f = viewFrame(c)!;
    expect(f.center).toEqual([0, 0, 0]);
    const [, yTop] = project(f, c.positions, 3, 0, 0);
    const [, yBottom] = project(f, c.positions, 4, 0, 0);
    expect(yTop).toBeLessThan(0);
    expect(yBottom).toBeGreaterThan(0);
  });

  it('上の向きが -y（COLMAP の地図）でも、上の点は画面の上に写る。90° 回すと横の点は奥に行く（画面の中央の列）', () => {
    const c = cloud([[0, 0, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1]], [0, -1, 0]);
    const f = viewFrame(c)!;
    expect(project(f, c.positions, 1, 0, 0)[1]).toBeLessThan(0);
    const [x0] = project(f, c.positions, 3, 0, 0);
    const [x1] = project(f, c.positions, 3, Math.PI / 2, 0);
    expect(Math.abs(x0)).toBeGreaterThan(0.5);
    expect(x1).toBeCloseTo(0, 6);
  });

  it('点が無ければ null', () => {
    expect(viewFrame(cloud([]))).toBeNull();
  });
});
