import { describe, expect, it } from 'vitest';
import { parseLiveCloud } from './liveCloud';

/** サーバー（livemap.py の write_points）と同じ形で作る。 */
function encode(version: number, points: number[][], colors: number[][], cameras: number[][], up: number[]): ArrayBuffer {
  const n = points.length;
  const m = cameras.length;
  const buf = new ArrayBuffer(28 + n * 15 + m * 12);
  const v = new DataView(buf);
  'LIVE'.split('').forEach((c, i) => v.setUint8(i, c.charCodeAt(0)));
  v.setUint32(4, version, true);
  v.setUint32(8, n, true);
  v.setUint32(12, m, true);
  up.forEach((x, i) => v.setFloat32(16 + i * 4, x, true));
  let at = 28;
  for (const p of points) for (const x of p) (v.setFloat32(at, x, true), (at += 4));
  for (const c of colors) for (const x of c) (v.setUint8(at, x), (at += 1));
  for (const c of cameras) for (const x of c) (v.setFloat32(at, x, true), (at += 4));
  return buf;
}

describe('parseLiveCloud', () => {
  it('点・色・カメラ・上の向きを読む（色の後ろが 4 バイト境界でなくても）', () => {
    const buf = encode(3, [[1, 2, 3], [-1, 0.5, 2]], [[255, 0, 10], [1, 2, 3]], [[0, 0, 0], [0.5, 0, 0], [1, 0, 0]], [0, -1, 0]);
    const c = parseLiveCloud(buf);
    expect(c.version).toBe(3);
    expect(Array.from(c.positions)).toEqual([1, 2, 3, -1, 0.5, 2]);
    expect(Array.from(c.colors)).toEqual([255, 0, 10, 1, 2, 3]);
    expect(Array.from(c.cameras)).toEqual([0, 0, 0, 0.5, 0, 0, 1, 0, 0]);
    expect(c.up).toEqual([0, -1, 0]);
  });

  it('形が違う・途中で切れていれば例外', () => {
    const buf = encode(1, [[1, 2, 3]], [[1, 2, 3]], [], [0, 1, 0]);
    expect(() => parseLiveCloud(buf.slice(0, buf.byteLength - 1))).toThrow('途中で切れて');
    const bad = buf.slice(0);
    new DataView(bad).setUint8(0, 'X'.charCodeAt(0));
    expect(() => parseLiveCloud(bad)).toThrow('形が違います');
    expect(() => parseLiveCloud(new ArrayBuffer(4))).toThrow('短すぎます');
  });
});
