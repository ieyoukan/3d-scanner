// 撮りながら作る（ライブの SfM）の、画面側の係。
//
//   push(写真)  撮影中に写真が 1 枚できるたびに呼ぶ。最初の 1 枚で作業場所を作る
//   間引く      サーバーが追いついていない間（送ったのにまだ地図に足していない写真が maxBacklog 枚以上）と、
//               前の写真から minGapMs たっていない写真は送らない。動画で撮ると 1 秒に 3 枚でき、サーバー（CPU）は
//               それに追いつけないので、全部送ると遅れがたまり、撮るのをやめた後も長く待つことになる。
//               プレビューなので、間引いても形は育つ（3D データを作るときは、撮った写真を全部使う）
//   送る        batch 枚ずつまとめて送る（送っている間に溜まった分は、次にまとめて送る。待ち行列が伸びすぎない）
//   見る        pollMs ごとに状態を読み、点群の版が上がったときだけ点群を読み直す
//   dispose     作業場所を消して止める（撮り終えた・やめた・画面を閉じた）
// 作業場所を作れなければ（このサーバーでは使えない等）、理由を error に出して、それ以上は送らない。
import { ApiError, type LiveStatus } from '../api/client';
import { parseLiveCloud, type LiveCloud } from './liveCloud';

export interface LiveApi {
  create(): Promise<{ id: string }>;
  add(id: string, images: Blob[]): Promise<number>;
  status(id: string): Promise<LiveStatus>;
  points(id: string): Promise<ArrayBuffer>;
  remove(id: string): void;
}

export interface LiveView {
  /** 作業場所を作った（1 枚目を送り始めた）。 */
  started: boolean;
  status: LiveStatus | null;
  cloud: LiveCloud | null;
  /** まだ送れていない写真の枚数。 */
  pending: number;
  error: string | null;
}

export interface LiveOptions {
  /** 1 回に送る枚数の上限。 */
  batch: number;
  /** 状態を読む間隔（ミリ秒）。 */
  pollMs: number;
  /** 前に受け取った写真からこれより短い間隔で来た写真は送らない（ミリ秒）。 */
  minGapMs: number;
  /** サーバーがまだ地図に足していない写真（送った・送っている・送る前）がこの枚数以上なら、新しい写真は送らない。 */
  maxBacklog: number;
}

const defaults: LiveOptions = { batch: 4, pollMs: 2000, minGapMs: 700, maxBacklog: 8 };

export class LiveSession {
  private id: Promise<string> | null = null;
  private resolvedId: string | null = null;
  private readonly queue: Blob[] = [];
  private sending = false;
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** サーバーに届いた枚数・いま送っている枚数・最後に受け取った時刻。 */
  private uploaded = 0;
  private inFlight = 0;
  private lastAccepted = -Infinity;
  private readonly opts: LiveOptions;
  private view: LiveView = { started: false, status: null, cloud: null, pending: 0, error: null };

  constructor(
    private readonly api: LiveApi,
    private readonly onChange: (v: LiveView) => void,
    opts: Partial<LiveOptions> = {},
  ) {
    this.opts = { ...defaults, ...opts };
  }

  /** 写真を 1 枚足す（間引く条件に当たれば送らない）。 */
  push(image: Blob, now = performance.now()) {
    if (this.disposed || this.view.error === UNAVAILABLE) return;
    if (now - this.lastAccepted < this.opts.minGapMs || this.backlog() >= this.opts.maxBacklog) return;
    this.lastAccepted = now;
    this.queue.push(image);
    this.set({ pending: this.queue.length, started: true });
    void this.send();
  }

  /** 作業場所を消して止める。 */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue.length = 0;
    if (this.resolvedId) this.api.remove(this.resolvedId);
    else void this.id?.then((id) => this.api.remove(id)).catch(() => {});
  }

  /** サーバーがまだ地図に足していない写真の枚数（送った − 扱った ＋ 送っている ＋ 送る前）。 */
  private backlog(): number {
    const processed = this.view.status?.processed ?? 0;
    return Math.max(0, this.uploaded - processed) + this.inFlight + this.queue.length;
  }

  private set(patch: Partial<LiveView>) {
    this.view = { ...this.view, ...patch };
    if (!this.disposed) this.onChange(this.view);
  }

  private ensureId(): Promise<string> {
    this.id ??= this.api.create().then(({ id }) => {
      this.resolvedId = id;
      if (this.disposed) {
        this.api.remove(id);
      } else {
        this.timer = setInterval(() => void this.poll(), this.opts.pollMs);
      }
      return id;
    });
    return this.id;
  }

  private async send() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length && !this.disposed) {
        let id: string;
        try {
          id = await this.ensureId();
        } catch (err) {
          this.id = null;
          const unavailable = err instanceof ApiError && (err.status === 503 || err.status === 429);
          this.queue.length = 0;
          this.set({ pending: 0, error: unavailable ? (err.status === 503 ? UNAVAILABLE : BUSY) : '撮りながら作るを始められませんでした。' });
          return;
        }
        const batch = this.queue.splice(0, this.opts.batch);
        this.inFlight = batch.length;
        this.set({ pending: this.queue.length });
        try {
          this.uploaded = await this.api.add(id, batch);
          if (this.view.error) this.set({ error: null });
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            // 上限の枚数に達した。以後は送らない。
            this.queue.length = 0;
            this.set({ pending: 0, error: '撮りながら作るの上限の枚数に達しました（撮影はそのまま続けられます）。' });
            return;
          }
          // 通信の問題。送れなかった分は捨てる（プレビューなので、撮った写真そのものは手元に残っている）。
          this.set({ error: '写真を送れませんでした。撮り続ければ、次の写真から送り直します。' });
        } finally {
          this.inFlight = 0;
        }
      }
    } finally {
      this.sending = false;
    }
  }

  private async poll() {
    if (this.polling || this.disposed || !this.resolvedId) return;
    this.polling = true;
    try {
      const status = await this.api.status(this.resolvedId);
      if (this.disposed) return;
      this.set({ status });
      if (status.version > (this.view.cloud?.version ?? 0)) {
        const cloud = parseLiveCloud(await this.api.points(this.resolvedId));
        if (!this.disposed) this.set({ cloud });
      }
    } catch {
      // 一時的な問題。次の回にまた読む。
    } finally {
      this.polling = false;
    }
  }
}

export const UNAVAILABLE = '撮りながら作るは、このサーバーでは使えません。';
const BUSY = '撮りながら作るを同時に使える数を超えています。少し待ってからお試しください。';
