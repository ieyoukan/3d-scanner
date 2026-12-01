// AR の検証の間、カメラ映像の上に重ねる画面（WebXR の DOM overlay）。
//
//   上      閉じる・経過時間・追跡の状態
//   その下  測った量（フレーム・見失い・高さ・道のり・速さ・始点から・中央まで・読み出し・目印のずれ）
//   下      測った区間の結果、メジャーの距離の選択、「始点にする」「ここまでを測る」「目印を置く」
import { useEffect, useRef } from 'react';
import type { ArCheckState } from './arCheck';
import { describeSegment } from './measure';

interface Props {
  state: ArCheckState | null;
  actual: number;
  onActual: (m: number) => void;
  onClose: () => void;
  onStart: () => void;
  onMeasure: () => void;
  onMarker: () => void;
  onClearCloud: () => void;
}

/** メジャーで測る距離の選択肢（メートル）。0 は「元の場所に戻った」。 */
export const actualChoices = [0, 0.5, 1, 2, 3];

const m = (v: number | null | undefined, digits = 2) => (v == null ? '—' : `${v.toFixed(digits)} m`);
const signed = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} m`;

export function ArCheckHud({ state, actual, onActual, onClose, onStart, onMeasure, onMarker, onClearCloud }: Props) {
  const root = useRef<HTMLDivElement>(null);

  // ボタンを押したときに、AR の「画面のタップ」（目印を置く）が起きないようにする。
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const block = (e: Event) => {
      if ((e.target as Element | null)?.closest('button, [data-panel]')) e.preventDefault();
    };
    el.addEventListener('beforexrselect', block);
    return () => el.removeEventListener('beforexrselect', block);
  }, []);

  const s = state;
  const rows: [string, string][] = s
    ? [
        ['フレーム', `${s.fps} fps・最長 ${Math.round(s.worstGapMs)}ms・詰まり ${s.longGaps} 回`],
        ['見失い', `${s.lostCount} 回・${s.lostSeconds.toFixed(1)} 秒・リセット ${s.resets} 回`],
        ['高さ', s.heightChange == null ? '—' : `${signed(s.heightChange)}（幅 ${s.heightRange.toFixed(2)} m）`],
        ['道のり', `${s.pathLength.toFixed(2)} m（揺れ込み ${s.rawPathLength.toFixed(2)} m）`],
        ['速さ', `最高 ${s.maxSpeed.toFixed(1)} m/s・飛び ${s.jumps} 回`],
        ...(s.fromStart
          ? ([['始点から', `水平 ${m(s.fromStart.horizontal)}・上下 ${signed(s.fromStart.vertical)}`]] as [string, string][])
          : []),
        ['中央まで', `面 ${m(s.hitDistance)}・深度 ${s.depthNote && s.depthDistance == null ? s.depthNote : m(s.depthDistance)}`],
        ...(s.cameraImage
          ? ([
              [
                'カメラ画像',
                `${s.cameraImage}${s.intrinsics ? `・fx ${s.intrinsics.fx.toFixed(0)} fy ${s.intrinsics.fy.toFixed(0)} cx ${s.intrinsics.cx.toFixed(0)} cy ${s.intrinsics.cy.toFixed(0)}` : ''}`,
              ],
            ] as [string, string][])
          : []),
        ...(s.readbackMs != null || s.photoMs != null
          ? ([['読み出し', `同期 ${s.readbackMs?.toFixed(1) ?? '—'} ms・写真 ${s.photoMs?.toFixed(0) ?? '—'} ms`]] as [string, string][])
          : []),
        ...(s.cloudPoints != null
          ? ([['点', `${s.cloudPoints.toLocaleString('en-US')} 点（${s.cloudFull ? '上限' : '2cm 格子'}）`]] as [string, string][])
          : []),
        ...(s.loopError ? ([['エラー', s.loopError]] as [string, string][]) : []),
        ...(s.markerPlaced
          ? ([['目印のずれ', s.anchorNote ?? (s.anchorDrift == null ? '—' : `${(s.anchorDrift * 100).toFixed(1)} cm（アンカーとの差）`)]] as [
              string,
              string,
            ][])
          : []),
      ]
    : [];

  return (
    <div ref={root} className="pointer-events-none fixed inset-0 z-50 flex select-none flex-col text-paper">
      <div className="pad-safe-t flex items-center justify-between gap-2 px-3 pt-2">
        <button
          type="button"
          aria-label="閉じる"
          onClick={onClose}
          className="pointer-events-auto grid size-11 place-items-center rounded-full bg-black/50"
        >
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
        <span
          role="status"
          className={`tabular rounded-full bg-black/60 px-3 py-1 text-sm font-semibold ${s && !s.tracking ? 'text-amber' : ''}`}
        >
          {s ? `${Math.floor(s.elapsedSeconds)} 秒・${s.tracking ? '追跡中' : '見失い中'}` : '準備中'}
        </span>
      </div>

      {s && (
        <dl data-panel className="tabular mx-3 mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-lg bg-black/60 px-3 py-2 text-xs">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-paper/70">{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}

      <div className="flex-1" />

      <div className="pad-safe-b flex flex-col gap-2 px-3 pb-4">
        {s && s.segments.length > 0 && (
          <ul data-panel className="tabular space-y-0.5 self-start rounded-lg bg-black/60 px-3 py-2 text-xs">
            {s.segments.slice(-3).map((g, i) => (
              <li key={i}>{describeSegment(g)}</li>
            ))}
          </ul>
        )}
        <div className="flex items-center gap-1.5 self-start rounded-full bg-black/60 p-1" role="radiogroup" aria-label="メジャーの距離">
          {actualChoices.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={actual === c}
              onClick={() => onActual(c)}
              className={`pointer-events-auto min-h-9 rounded-full px-3 text-xs font-semibold ${actual === c ? 'bg-paper text-ink' : ''}`}
            >
              {c === 0 ? '戻った' : `${c} m`}
            </button>
          ))}
        </div>
        <div className={`grid gap-2 ${s?.cloudPoints != null ? 'grid-cols-4' : 'grid-cols-3'}`}>
          <HudButton onClick={onStart} disabled={!s?.tracking}>
            始点にする
          </HudButton>
          <HudButton onClick={onMeasure} disabled={!s?.tracking || !s.fromStart}>
            ここまでを測る
          </HudButton>
          <HudButton onClick={onMarker} disabled={!s?.tracking}>
            目印を置く
          </HudButton>
          {s?.cloudPoints != null && (
            <HudButton onClick={onClearCloud} disabled={s.cloudPoints === 0}>
              点を消す
            </HudButton>
          )}
        </div>
        <p className="text-center text-xs text-paper/80 drop-shadow">画面をタップしても、照準の所に目印を置けます</p>
      </div>
    </div>
  );
}

function HudButton({ children, onClick, disabled }: { children: React.ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="pointer-events-auto min-h-12 rounded-lg border border-paper/60 bg-black/50 px-2 text-sm font-semibold disabled:opacity-40"
    >
      {children}
    </button>
  );
}
