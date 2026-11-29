// 撮りながら作るのプレビュー。届いた写真から育っていく点群を、上の向きのまわりにゆっくり回して見せる。
// 撮影の映像の上にも、AR の画面の上にも重ねるので、WebGL ではなく 2D の canvas に点を打つ（3 万点でも数 ms）。
import { useEffect, useMemo, useRef } from 'react';
import type { LiveView } from './liveSession';
import { project, viewFrame } from './liveProjection';

/** 1 秒に回る角度（ラジアン）と、見下ろす角度。 */
const spin = 0.45;
const tilt = 0.45;

export function LivePreview({ view, size = 132 }: { view: LiveView; size?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cloud = view.cloud;
  const frame = useMemo(() => (cloud ? viewFrame(cloud) : null), [cloud]);

  useEffect(() => {
    const el = canvas.current;
    if (!el || !cloud || !frame) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(size * dpr);
    el.width = w;
    el.height = w;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    const image = ctx.createImageData(w, w);
    const px = image.data;
    const n = cloud.positions.length / 3;
    const m = cloud.cameras.length / 3;
    const half = w / 2;
    const scale = half * 0.9;
    const dot = dpr >= 2 ? 2 : 1;
    let raf = 0;
    const t0 = performance.now();
    const plot = (x: number, y: number, r: number, g: number, b: number) => {
      const sx = Math.round(half + x * scale);
      const sy = Math.round(half + y * scale);
      for (let dy = 0; dy < dot; dy++) {
        for (let dx = 0; dx < dot; dx++) {
          const X = sx + dx;
          const Y = sy + dy;
          if (X < 0 || Y < 0 || X >= w || Y >= w) continue;
          const k = (Y * w + X) * 4;
          px[k] = r;
          px[k + 1] = g;
          px[k + 2] = b;
          px[k + 3] = 255;
        }
      }
    };
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (document.hidden) return;
      px.fill(0);
      const yaw = ((now - t0) / 1000) * spin;
      for (let i = 0; i < n; i++) {
        const [x, y] = project(frame, cloud.positions, i, yaw, tilt);
        plot(x, y, cloud.colors[i * 3]!, cloud.colors[i * 3 + 1]!, cloud.colors[i * 3 + 2]!);
      }
      // 撮った道（地図に入った写真のカメラ）は琥珀色。
      for (let i = 0; i < m; i++) {
        const [x, y] = project(frame, cloud.cameras, i, yaw, tilt);
        plot(x, y, 242, 169, 59);
      }
      ctx.putImageData(image, 0, 0);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [cloud, frame, size]);

  const st = view.status;
  const busy = view.pending > 0 || !!st?.working;
  const text = view.error
    ? view.error
    : !st
      ? '送っています…'
      : st.registered > 0
        ? `${st.images} 枚中 ${st.registered} 枚・${st.points.toLocaleString('en-US')} 点`
        : `${st.images} 枚・形を探しています`;

  return (
    <div className="pointer-events-none flex w-fit flex-col items-center gap-1 rounded-xl bg-black/55 p-1.5 text-paper" aria-label="撮りながら作る">
      {cloud && frame ? (
        <canvas ref={canvas} style={{ width: size, height: size }} className="rounded-lg" aria-hidden />
      ) : (
        <div style={{ width: size, height: size }} className="grid place-items-center text-xs text-paper/70">
          {view.error ? '' : '形ができるのを待っています'}
        </div>
      )}
      <span
        role="status"
        style={{ maxWidth: size }}
        className={`tabular flex items-center gap-1.5 text-[11px] leading-tight ${view.error ? 'text-amber' : ''}`}
      >
        {busy && !view.error && (
          <span className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
        )}
        {text}
      </span>
    </div>
  );
}
