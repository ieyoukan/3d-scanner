import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { heightColor, sampleGrid, transformPoint, unprojectDepth, VoxelCloud } from './depthCloud';

describe('unprojectDepth', () => {
  it('投影行列で画面に写した点を、深さから元の位置に戻せる（主点がずれていても）', () => {
    const cam = new THREE.PerspectiveCamera(70, 720 / 1600, 0.01, 100);
    cam.setViewOffset(720, 1600, 25, -40, 720, 1600);
    const p = cam.projectionMatrix.elements;
    const point = new THREE.Vector3(0.4, -0.3, -1.7); // 視点の座標（-z が前）
    const ndc = point.clone().applyMatrix4(cam.projectionMatrix);
    const u = (ndc.x + 1) / 2;
    const v = (1 - ndc.y) / 2;
    const back = unprojectDepth(u, v, 1.7, p);
    expect(back[0]).toBeCloseTo(0.4, 9);
    expect(back[1]).toBeCloseTo(-0.3, 9);
    expect(back[2]).toBeCloseTo(-1.7, 9);
  });

  it('カメラの姿勢で世界の座標に移す', () => {
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(1, 1.5, -2),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2),
      new THREE.Vector3(1, 1, 1),
    );
    const w = transformPoint(m.elements, [0, 0, -1]); // 前に 1m。y 軸で 90° 回ると -x を向く
    expect(w[0]).toBeCloseTo(0, 9);
    expect(w[1]).toBeCloseTo(1.5, 9);
    expect(w[2]).toBeCloseTo(-2, 9);
    const v = new THREE.Vector3(0, 0, -1).applyMatrix4(m);
    expect(w).toEqual([v.x, v.y, v.z].map((x) => expect.closeTo(x, 9)));
  });
});

describe('VoxelCloud', () => {
  it('同じ升目（2cm）には 1 点だけ。上限を超えたら積まない', () => {
    const c = new VoxelCloud(0.02, 3);
    expect(c.add([0.001, 0.001, 0.001], [1, 1, 1])).toBe(true);
    expect(c.add([0.015, 0.019, 0.0], [1, 1, 1])).toBe(false); // 同じ升目
    expect(c.add([0.021, 0, 0], [1, 1, 1])).toBe(true);
    expect(c.add([-0.001, 0, 0], [1, 1, 1])).toBe(true); // 負の側は別の升目
    expect(c.full).toBe(true);
    expect(c.add([1, 1, 1], [1, 1, 1])).toBe(false);
    expect(c.count).toBe(3);
    expect(Array.from(c.positions.slice(3, 6))).toEqual([expect.closeTo(0.021, 6), 0, 0]);
    c.clear();
    expect(c.count).toBe(0);
    expect(c.add([0.001, 0.001, 0.001], [1, 1, 1])).toBe(true);
  });
});

describe('heightColor と sampleGrid', () => {
  it('高さで色を変える。格子は内側 90% を均等に読む', () => {
    expect(heightColor(0, 0, 1)).not.toEqual(heightColor(1, 0, 1));
    expect(heightColor(-5, 0, 1)).toEqual(heightColor(0, 0, 1));
    const g = sampleGrid(4);
    expect(g).toHaveLength(16);
    expect(g[0]![0]).toBeCloseTo(0.1625, 9);
    expect(Math.max(...g.map(([u]) => u))).toBeCloseTo(0.8375, 9);
  });
});
