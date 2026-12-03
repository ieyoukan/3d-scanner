import { useEffect, useState } from 'react';
import { fetchFrameUsage } from '../api/client';
import type { FrameUsage, StepStatus } from '../api/types';

type Filter = 'all' | 'registered' | 'excluded';
type PhotoStep = 'registered' | 'depthMap';

export function FrameUsagePanel({ scanId, sfmStatus, mvsStatus }: { scanId: string; sfmStatus: StepStatus; mvsStatus: StepStatus }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<FrameUsage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [filter, setFilter] = useState<Filter>('all');
  const [limit, setLimit] = useState(18);
  const [selectedStep, setSelectedStep] = useState<PhotoStep>('registered');

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void fetchFrameUsage(scanId, controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) {
        setItems(items);
        setError(null);
      }
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '写真を読み込めませんでした。');
    });
    return () => controller.abort();
  }, [open, retry, scanId, sfmStatus, mvsStatus]);

  const hasDepth = items?.some((photo) => photo.depthMap != null) ?? false;
  const step = hasDepth ? selectedStep : 'registered';
  const registered = items?.filter((photo) => photo[step] === true).length ?? 0;
  const excluded = items?.filter((photo) => photo[step] === false).length ?? 0;
  const known = items !== null && registered + excluded === items.length && items.length > 0;
  const shown = items?.filter((photo) => !known || filter === 'all' || photo[step] === (filter === 'registered')) ?? [];
  const usedLabel = step === 'registered' ? '採用' : '深度あり';
  const unusedLabel = step === 'registered' ? '未採用' : '深度なし';

  return (
    <details className="mt-3 border-t border-line pt-1" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded text-sm font-semibold focus-visible:outline-2">
        写真の使用状況
        {known && <span className="tabular text-mute">{usedLabel} {registered}/{items.length}枚</span>}
      </summary>
      {open && (
        <div className="space-y-3 pb-1">
          {error ? (
            <div role="status" className="text-sm">
              <p className="text-bad">{error}</p>
              <button type="button" className="min-h-11 underline" onClick={() => { setError(null); setRetry(retry + 1); }}>
                再読み込み
              </button>
            </div>
          ) : items === null ? (
            <p role="status" className="text-sm text-mute">写真を読み込んでいます。</p>
          ) : (
            <>
              {hasDepth && (
                <div className="flex flex-wrap gap-x-4" role="group" aria-label="写真を確認する工程">
                  {([['registered', 'SfMへの登録'], ['depthMap', 'MVSの深度画像']] as const).map(([value, label]) => (
                    <button key={value} type="button" aria-pressed={step === value}
                      onClick={() => { setSelectedStep(value); setFilter('all'); setLimit(18); }}
                      className={`min-h-11 border-b-2 text-sm ${step === value ? 'border-paper font-semibold' : 'border-transparent text-mute'}`}>
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <p className="text-sm text-mute">
                {step === 'depthMap'
                  ? '各写真を基準に奥行き画像が作られたかを示します。最終モデルへの反映は、点群を統合するときに決まります。'
                  : known
                    ? '採用は、使ったSfM地図に登録された写真です。'
                    : 'このスキャンでは写真ごとのSfMへの採用がまだ分かりません。'}
              </p>
              {!hasDepth && mvsStatus === 'succeeded' && (
                <p className="text-sm text-mute">このスキャンには、写真ごとの深度画像の記録がありません。</p>
              )}
              {known && (
                <div className="flex flex-wrap gap-2" role="group" aria-label="採用状況で写真を絞り込む">
                  {([
                    ['all', `すべて ${items.length}`],
                    ['registered', `${usedLabel} ${registered}`],
                    ['excluded', `${unusedLabel} ${excluded}`],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={filter === value}
                      onClick={() => { setFilter(value); setLimit(18); }}
                      className={`min-h-11 rounded-lg border px-3 text-sm ${filter === value ? 'border-paper bg-raised' : 'border-line text-mute'}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              {shown.length === 0 ? (
                <p className="text-sm text-mute">該当する写真はありません。</p>
              ) : (
                <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                  {shown.slice(0, limit).map((photo) => (
                    <li key={photo.previewUrl} className="overflow-hidden rounded-lg border border-line">
                      <img src={photo.previewUrl} alt={`${photo.index}枚目の写真`} loading="lazy" decoding="async"
                        className="aspect-square w-full bg-ink object-contain" />
                      <p className="flex flex-wrap justify-between gap-x-1 px-1.5 py-1.5 text-xs">
                        <span className="tabular">{photo.index}枚目</span>
                        {photo[step] != null && <span className={photo[step] ? 'text-ok' : 'text-amber'}>
                          {photo[step] ? usedLabel : unusedLabel}
                        </span>}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
              {shown.length > limit && (
                <button type="button" onClick={() => setLimit(limit + 18)} className="min-h-11 text-sm underline underline-offset-4">
                  さらに写真を見る
                </button>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
}
