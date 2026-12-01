import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ArCheckState } from './arCheck';
import { ArCheckHud } from './ArCheckHud';
import { segment } from './measure';

const state = (extra: Partial<ArCheckState> = {}): ArCheckState => ({
  elapsedSeconds: 12.4,
  tracking: true,
  lostCount: 1,
  lostSeconds: 0.6,
  resets: 0,
  fps: 58,
  worstGapMs: 120,
  longGaps: 2,
  heightChange: 0.12,
  heightRange: 0.3,
  pathLength: 3.4,
  rawPathLength: 5.1,
  maxSpeed: 1.2,
  jumps: 0,
  fromStart: null,
  hitDistance: 1.234,
  depthDistance: null,
  depthNote: '深度に対応していません',
  cameraImage: null,
  intrinsics: null,
  readbackMs: null,
  photoMs: null,
  markerPlaced: false,
  anchorDrift: null,
  anchorNote: null,
  segments: [],
  features: ['local', 'dom-overlay'],
  cloudPoints: null,
  cloudFull: false,
  loopError: null,
  ...extra,
});

const render = (s: ArCheckState | null) =>
  renderToStaticMarkup(
    createElement(ArCheckHud, {
      state: s,
      actual: 1,
      onActual: () => {},
      onClose: () => {},
      onStart: () => {},
      onMeasure: () => {},
      onMarker: () => {},
      onClearCloud: () => {},
    }),
  );

describe('ArCheckHud', () => {
  it('測った量を出す。使えないものは理由を出す', () => {
    const html = render(state());
    expect(html).toContain('12 秒・追跡中');
    expect(html).toContain('58 fps・最長 120ms・詰まり 2 回');
    expect(html).toContain('+0.12 m（幅 0.30 m）');
    expect(html).toContain('面 1.23 m・深度 深度に対応していません');
    // 始点が無いので「ここまでを測る」は押せない。読み出し・目印の行は出さない。
    expect(html).toMatch(/disabled=""[^>]*>ここまでを測る/);
    expect(html).not.toContain('読み出し');
    expect(html).not.toContain('目印のずれ');
    expect(html).not.toContain('点を消す');
  });

  it('深度で点を積むなら、点の数と「点を消す」を出す', () => {
    const html = render(state({ cloudPoints: 12345 }));
    expect(html).toContain('12,345 点（2cm 格子）');
    expect(html).toContain('点を消す');
    expect(render(state({ cloudPoints: 200000, cloudFull: true }))).toContain('200,000 点（上限）');
  });

  it('始点・区間・読み出し・目印のずれを出す。見失っている間はボタンを押せない', () => {
    const html = render(
      state({
        tracking: false,
        fromStart: segment([0, 0, 0], [1, 0.05, 0], 0),
        segments: [segment([0, 0, 0], [0.97, 0, 0], 1)],
        readbackMs: 6.24,
        cameraImage: '720×1600',
        intrinsics: { fx: 1089.2, fy: 1089.2, cx: 360, cy: 800.4 },
        photoMs: 80.4,
        markerPlaced: true,
        anchorDrift: 0.012,
      }),
    );
    expect(html).toContain('見失い中');
    expect(html).toContain('水平 1.00 m・上下 +0.05 m');
    expect(html).toContain('1 m 歩いて 0.97 m（-3%）');
    expect(html).toContain('同期 6.2 ms・写真 80 ms');
    expect(html).toContain('720×1600・fx 1089 fy 1089 cx 360 cy 800');
    expect(html).toContain('1.2 cm（アンカーとの差）');
    expect(html).toMatch(/disabled=""[^>]*>始点にする/);
  });

  it('始まる前は「準備中」', () => {
    expect(render(null)).toContain('準備中');
  });

  it('毎フレームの処理で失敗したら、その理由を出す', () => {
    expect(render(state())).not.toContain('エラー');
    expect(render(state({ loopError: 'TypeError: x is undefined' }))).toContain('TypeError: x is undefined');
  });
});
