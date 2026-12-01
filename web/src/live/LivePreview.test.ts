import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LivePreview } from './LivePreview';
import type { LiveView } from './liveSession';

const view = (extra: Partial<LiveView> = {}): LiveView => ({ started: true, status: null, cloud: null, pending: 0, error: null, ...extra });
const status = { images: 12, registered: 10, points: 4821, version: 3, processed: 12, working: false, seconds: 3.2 };
const render = (v: LiveView) => renderToStaticMarkup(createElement(LivePreview, { view: v }));

describe('LivePreview', () => {
  it('状態に応じた一言を出す', () => {
    expect(render(view({ pending: 2 }))).toContain('送っています');
    expect(render(view({ status: { ...status, registered: 0 } }))).toContain('12 枚・形を探しています');
    expect(render(view({ status }))).toContain('12 枚中 10 枚・4,821 点');
    expect(render(view({ status, error: '写真を送れませんでした。' }))).toContain('写真を送れませんでした。');
  });

  it('送っている・形を作っている間は回る印を出す', () => {
    expect(render(view({ status: { ...status, working: true } }))).toContain('animate-spin');
    expect(render(view({ status }))).not.toContain('animate-spin');
  });
});
