import { describe, expect, it } from 'vitest';
import { defaultSettings, loadSettings, normalize, presetOf, presets, saveSettings, withCameraAccess, withDepth } from './settings';

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('AR の検証の設定', () => {
  it('覚えた設定を読み戻す。無ければ既定（AR だけ）', () => {
    const s = memory();
    expect(loadSettings(s)).toEqual(defaultSettings);
    const capture = presets.find((p) => p.key === 'capture')!.settings;
    saveSettings({ ...capture, depth: true }, s);
    expect(loadSettings(s)).toEqual({ ...capture, depth: true });
  });

  it('壊れた値・おかしな値は既定の値にする', () => {
    const s = memory();
    s.setItem('arCheck.settings', '{oops');
    expect(loadSettings(s)).toEqual(defaultSettings);
    expect(normalize({ referenceSpace: 'mars', scoreMs: -5, photoMs: 'x', depth: 1, cameraAccess: true })).toEqual({
      ...defaultSettings,
      cameraAccess: true,
    });
  });

  it('プリセットと同じかが分かる', () => {
    for (const p of presets) expect(presetOf(p.settings)?.key).toBe(p.key);
    expect(presetOf({ ...defaultSettings, depth: true })).toBeNull();
  });

  it('点を積むなら深度も使う。深度を切ると点を積むのもやめる', () => {
    expect(withDepth(defaultSettings, false, true)).toMatchObject({ depth: true, depthCloud: true });
    expect(withDepth({ ...defaultSettings, depth: true, depthCloud: true }, false)).toMatchObject({ depth: false, depthCloud: false });
    expect(normalize({ depthCloud: true })).toMatchObject({ depth: true, depthCloud: true });
  });

  it('カメラ画像を切ると、読み出しも無しになる', () => {
    const capture = presets.find((p) => p.key === 'capture')!.settings;
    expect(withCameraAccess(capture, false)).toMatchObject({ cameraAccess: false, scoreMs: 0, photoMs: 0 });
    expect(withCameraAccess(defaultSettings, true).cameraAccess).toBe(true);
  });
});
