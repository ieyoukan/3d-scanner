import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { LiveSession, UNAVAILABLE, type LiveApi, type LiveView } from './liveSession';

const blob = (s: string) => new Blob([s]);
const tick = () => new Promise((r) => setTimeout(r, 5));

function cloudBuffer(version: number): ArrayBuffer {
  const buf = new ArrayBuffer(28);
  const v = new DataView(buf);
  'LIVE'.split('').forEach((c, i) => v.setUint8(i, c.charCodeAt(0)));
  v.setUint32(4, version, true);
  return buf;
}

function fakeApi(opts: { createError?: unknown; addError?: unknown } = {}) {
  const sent: number[] = [];
  /** サーバーが地図に足した枚数（null なら届いた枚数と同じ＝すぐ追いつく）。 */
  let processed: number | null = null;
  const removed: string[] = [];
  let version = 0;
  let pointsReads = 0;
  let releaseAdd: (() => void) | null = null;
  let holdAdd = false;
  const api: LiveApi = {
    async create() {
      if (opts.createError) throw opts.createError;
      return { id: 'live-1' };
    },
    async add(_id, images) {
      if (opts.addError) throw opts.addError;
      if (holdAdd) await new Promise<void>((r) => (releaseAdd = r));
      sent.push(images.length);
      version += 1;
      return sent.reduce((a, b) => a + b, 0);
    },
    async status() {
      const images = sent.reduce((a, b) => a + b, 0);
      return { images, registered: 0, points: 0, version, processed: processed ?? images, working: false, seconds: 0 };
    },
    async points() {
      pointsReads += 1;
      return cloudBuffer(version);
    },
    remove(id) {
      removed.push(id);
    },
  };
  return {
    api,
    sent,
    removed,
    reads: () => pointsReads,
    setProcessed: (n: number | null) => (processed = n),
    hold: () => (holdAdd = true),
    release: () => {
      holdAdd = false;
      releaseAdd?.();
    },
  };
}

describe('LiveSession', () => {
  it('送っている間に溜まった写真は、次にまとめて送る。版が上がったときだけ点群を読む', async () => {
    const f = fakeApi();
    let view: LiveView | null = null;
    const s = new LiveSession(f.api, (v) => (view = v), { batch: 4, pollMs: 10, minGapMs: 0 });
    f.hold();
    s.push(blob('1'));
    await tick();
    for (let i = 2; i <= 7; i++) s.push(blob(String(i)));
    expect(view!.pending).toBe(6);
    f.release();
    await tick();
    await tick();
    expect(f.sent).toEqual([1, 4, 2]);
    await new Promise((r) => setTimeout(r, 40));
    expect(view!.status?.images).toBe(7);
    expect(view!.cloud?.version).toBe(3);
    const reads = f.reads();
    await new Promise((r) => setTimeout(r, 40));
    expect(f.reads()).toBe(reads); // 版が変わらなければ読み直さない
    s.dispose();
    expect(f.removed).toEqual(['live-1']);
  });

  it('このサーバーで使えなければ、理由を出してそれ以上送らない', async () => {
    const f = fakeApi({ createError: new ApiError(503, 'live_unavailable', 'x') });
    let view: LiveView | null = null;
    const s = new LiveSession(f.api, (v) => (view = v), { batch: 4, pollMs: 10 });
    s.push(blob('1'));
    await tick();
    expect(view!.error).toBe(UNAVAILABLE);
    s.push(blob('2'));
    await tick();
    expect(f.sent).toEqual([]);
    s.dispose();
  });

  it('上限の枚数に達したら送るのをやめる', async () => {
    const f = fakeApi({ addError: new ApiError(409, 'live_full', 'x') });
    let view: LiveView | null = null;
    const s = new LiveSession(f.api, (v) => (view = v), { batch: 4, pollMs: 1000, minGapMs: 0 });
    s.push(blob('1'));
    s.push(blob('2'));
    await tick();
    expect(view!.error).toContain('上限');
    expect(view!.pending).toBe(0);
    s.dispose();
  });

  it('前の写真から minGapMs たっていない写真は送らない', async () => {
    const f = fakeApi();
    const s = new LiveSession(f.api, () => {}, { batch: 4, pollMs: 1000, minGapMs: 700 });
    s.push(blob('1'), 0);
    s.push(blob('2'), 300); // 間が短い
    s.push(blob('3'), 700);
    s.push(blob('4'), 1000); // 間が短い
    s.push(blob('5'), 1500);
    await tick();
    await tick();
    expect(f.sent.reduce((a, b) => a + b, 0)).toBe(3);
    s.dispose();
  });

  it('サーバーが追いついていない間は新しい写真を送らず、追いついたらまた送る', async () => {
    const f = fakeApi();
    let view: LiveView | null = null;
    const s = new LiveSession(f.api, (v) => (view = v), { batch: 4, pollMs: 10, minGapMs: 0, maxBacklog: 4 });
    f.setProcessed(0); // サーバーはまだ 1 枚も足していない
    for (let i = 1; i <= 10; i++) s.push(blob(String(i)));
    await new Promise((r) => setTimeout(r, 40));
    expect(f.sent.reduce((a, b) => a + b, 0)).toBe(4); // 送った 4 枚が足されるまで、残りは送らない
    expect(view!.status?.processed).toBe(0);
    f.setProcessed(null); // 追いついた
    await new Promise((r) => setTimeout(r, 40));
    s.push(blob('11'));
    await tick();
    await tick();
    expect(f.sent.reduce((a, b) => a + b, 0)).toBe(5);
    s.dispose();
  });
});
