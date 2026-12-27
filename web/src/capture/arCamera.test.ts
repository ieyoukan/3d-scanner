import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeGrabber } from './arCamera';

function mockRenderer() {
  const original = new THREE.WebGLRenderTarget(1, 1);
  let target: THREE.WebGLRenderTarget | null = original;
  const photos = new WeakMap<THREE.WebGLRenderTarget, number>();
  const renderer = {
    xr: { enabled: true },
    getRenderTarget: () => target,
    setRenderTarget: (next: THREE.WebGLRenderTarget | null) => { target = next; },
    render: (scene: THREE.Scene) => {
      const quad = scene.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
      photos.set(target!, quad.material.uniforms.tex!.value.userData.id);
    },
    readRenderTargetPixelsAsync: vi.fn(),
    readRenderTargetPixels: vi.fn((rt: THREE.WebGLRenderTarget, _x: number, _y: number, _w: number, _h: number, pixels: Uint8Array) => {
      pixels.set([photos.get(rt)!, 0, 0, 255]);
    }),
  };
  return { renderer, grab: makeGrabber(renderer as unknown as THREE.WebGLRenderer), original };
}

function texture(id: number) {
  const tex = new THREE.Texture();
  tex.userData.id = id;
  return tex;
}

describe('ARの写真の読み出し', () => {
  beforeEach(() => {
    vi.stubGlobal('ImageData', class {
      constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
    });
    vi.stubGlobal('createImageBitmap', (data: ImageData) => Promise.resolve(data));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('非同期の読み出しが失敗しても、次の候補を上書きせず元の写真を読み直す', async () => {
    const { renderer, grab, original } = mockRenderer();
    renderer.readRenderTargetPixelsAsync.mockRejectedValue(new Error('GPUの応答なし'));
    grab.keepCandidate(texture(1), 2, 2);
    const first = grab.readCandidate();
    grab.keepCandidate(texture(2), 2, 2);
    expect(await first).toMatchObject({ data: expect.objectContaining({ 0: 1 }) });
    expect(await grab.readCandidate()).toMatchObject({ data: expect.objectContaining({ 0: 2 }) });
    expect(renderer.readRenderTargetPixelsAsync).toHaveBeenCalledTimes(1);
    expect(renderer.getRenderTarget()).toBe(original);
    expect(renderer.xr.enabled).toBe(true);
    grab.dispose();
  });

  it('GPUの通知が来なくても待ち続けず、同期で同じ写真を取り出す', async () => {
    vi.useFakeTimers();
    const { renderer, grab } = mockRenderer();
    renderer.readRenderTargetPixelsAsync.mockReturnValue(new Promise(() => {}));
    const shot = grab.snapshot(texture(3), 2, 2);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await shot).toMatchObject({ data: expect.objectContaining({ 0: 3 }) });
    grab.dispose();
  });

  it('両方で画素が返らなければ空の画像を保存しない', async () => {
    const { renderer, grab } = mockRenderer();
    renderer.readRenderTargetPixelsAsync.mockResolvedValue(undefined);
    renderer.readRenderTargetPixels.mockImplementation(() => {});
    await expect(grab.snapshot(texture(3), 2, 2)).rejects.toThrow('GPUから写真を読み出せませんでした。');
    grab.dispose();
  });
});
