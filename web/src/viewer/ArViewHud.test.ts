import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ArViewState } from './arView';
import { ArViewHud } from './ArViewHud';

const state = (extra: Partial<ArViewState> = {}): ArViewState => ({
  phase: 'overlay',
  mode: 'vps',
  checkingSeconds: 0,
  expectedSeconds: 40,
  matches: 512,
  failure: null,
  seeThrough: false,
  error: null,
  realigning: false,
  sinceFixSeconds: 3.4,
  realignMisses: 0,
  scaleNote: null,
  engine: 'resident',
  lastSeconds: 1.62,
  ...extra,
});

const render = (s: ArViewState | null) =>
  renderToStaticMarkup(
    createElement(ArViewHud, { state: s, onClose: () => {}, onAlign: () => {}, onSeeThrough: () => {}, onMode: () => {} }),
  );

describe('ArViewHud', () => {
  it('照合で追う: 何秒前に合わせたか・方式とかかった秒数を出す', () => {
    const html = render(state());
    expect(html).toContain('特徴点 512 個で一致・3 秒前・常駐 1.6 秒');
    expect(html).toMatch(/aria-checked="true"[^>]*>照合で追う/);
    expect(html).not.toContain('大きさ');
  });

  it('AR で追う: 大きさを出し、合わせ直しの秒数は出さない', () => {
    const html = render(state({ mode: 'ar', scaleNote: '1 = 0.83 m（面に当てて、4 本）', engine: 'cli', lastSeconds: 38.2 }));
    expect(html).toContain('大きさ 1 = 0.83 m（面に当てて、4 本）');
    expect(html).toContain('特徴点 512 個で一致・CLI 38.2 秒');
    expect(html).toMatch(/aria-checked="true"[^>]*>AR で追う/);
  });

  it('重ねる前: AR で追うなら、床や机を中央に写すよう促す', () => {
    expect(render(state({ phase: 'ready', mode: 'ar' }))).toContain('床や机が中央に写るように');
    expect(render(state({ phase: 'checking', checkingSeconds: 2 }))).toContain('その場で待つ（向きは変えてよい）');
  });
});
