// AR の検証（/ar-check）。AR（ARCore）が測る位置が実際の動きと合っているかを、設定を変えながら確かめる。
// 何を測るかは archeck/arCheck.ts、設定の意味は archeck/settings.ts を参照。
// 終わるたびに記録をサーバー（ar-logs/）に送る。送れなければ、もう一度送るか端末に保存できる。
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { saveArLog } from '../api/client';
import { ArCheckSetupError, startArCheck, type ArCheckController, type ArCheckLog, type ArCheckState } from '../archeck/arCheck';
import { ArCheckHud } from '../archeck/ArCheckHud';
import { describeSegment } from '../archeck/measure';
import {
  loadSettings,
  photoChoices,
  presetOf,
  presets,
  saveSettings,
  scoreChoices,
  withCameraAccess,
  withDepth,
  type ArCheckSettings,
  type ReferenceSpace,
} from '../archeck/settings';
import { arSupported } from '../capture/arSupport';
import { Button, buttonClass } from '../ui/Button';
import { BackIcon, DownloadIcon } from '../ui/icons';

interface Run {
  key: number;
  label: string;
  log: ArCheckLog;
  upload: { kind: 'sending' } | { kind: 'sent'; id: string } | { kind: 'failed'; message: string };
}

const spaces: { value: ReferenceSpace; label: string }[] = [
  { value: 'local', label: 'local' },
  { value: 'local-floor', label: 'local-floor' },
  { value: 'unbounded', label: 'unbounded' },
];

export function ArCheckPage() {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [settings, setSettingsState] = useState<ArCheckSettings>(() => loadSettings());
  const [active, setActive] = useState(false);
  const [state, setState] = useState<ArCheckState | null>(null);
  const [actual, setActual] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const ctl = useRef<ArCheckController | null>(null);
  const preset = presetOf(settings);

  useEffect(() => {
    void arSupported().then(setSupported);
    return () => ctl.current?.end();
  }, []);

  const setSettings = (s: ArCheckSettings) => {
    setSettingsState(s);
    saveSettings(s);
  };

  const upload = (key: number, log: ArCheckLog) => {
    setRuns((rs) => rs.map((r) => (r.key === key ? { ...r, upload: { kind: 'sending' } } : r)));
    saveArLog(log)
      .then((id) => setRuns((rs) => rs.map((r) => (r.key === key ? { ...r, upload: { kind: 'sent', id } } : r))))
      .catch((err: unknown) =>
        setRuns((rs) =>
          rs.map((r) =>
            r.key === key ? { ...r, upload: { kind: 'failed', message: err instanceof Error ? err.message : '送れませんでした。' } } : r,
          ),
        ),
      );
  };

  const start = () => {
    const overlay = root.current;
    if (!overlay || active) return;
    setNotice(null);
    setState(null);
    setActive(true);
    const label = preset?.label ?? '細かく決めた設定';
    // AR は利用者の操作の中で頼む必要があるので、この中で（await を挟まずに）始める。
    startArCheck({
      overlay,
      settings,
      onState: setState,
      onEnded: (log) => {
        ctl.current = null;
        setActive(false);
        setState(null);
        const key = Date.now();
        setRuns((rs) => [{ key, label, log, upload: { kind: 'sending' } }, ...rs]);
        upload(key, log);
      },
    })
      .then((c) => {
        ctl.current = c;
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'AR を始められませんでした。';
        setActive(false);
        setNotice(message);
        // 始められなかったことも記録に送る（端末ごとの失敗の理由を、後でサーバーで読めるように）。
        void saveArLog({
          version: 1,
          kind: 'ar-check-failed',
          startedAt: new Date().toISOString(),
          userAgent: navigator.userAgent,
          settings,
          afterStart: err instanceof ArCheckSetupError,
          message,
        }).catch(() => {});
      });
  };

  return (
    // 画面（文書）そのものは動かさず、中身だけを動かす（撮影・ビューアの画面と同じ）。AR の上の画面（DOM overlay）は
    // 全画面に広げて出すが、文書が下まで動かされていると出ない端末があるかもしれないので、念のため揃える。
    <div className="mx-auto flex h-dvh max-w-2xl flex-col">
      <header className="pad-safe-t flex items-center justify-between gap-3 px-4 pb-2">
        <Link to="/" className="-ml-2 flex min-h-11 items-center gap-1 px-2 text-sm">
          <BackIcon />
          撮影画面
        </Link>
        <h1 className="text-base font-semibold tracking-wide">AR の検証</h1>
        <span className="w-[5.5rem]" aria-hidden="true" />
      </header>

      <main className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 pb-10 text-sm">
        <section className="space-y-2">
          <p className="text-mute">
            AR が測る自分の位置が、実際に動いた距離と合っているかを確かめます。設定を変えて同じ歩き方をし、結果を比べます。
          </p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>床にメジャーで 1〜3 m を測り、始めと終わりに印を置く。</li>
            <li>始めの印の上で「始点にする」。終わりの印まで歩いて、距離を選んで「ここまでを測る」。</li>
            <li>始めの印に戻り、「戻った」を選んで測る（どれだけずれたか）。</li>
            <li>机などに「目印を置く」。歩き回っても、目印が実物の同じ所に留まっているかを見る。</li>
          </ol>
          <p className="text-mute">
            「深度で点を積む」をオンにすると、撮りながら形が点で育っていきます。AR の位置がずれると、同じ物が二重になります。
          </p>
          <p className="text-mute">終わると記録をサーバーに送ります（端末に保存もできます）。</p>
        </section>

        <section className="space-y-3" aria-labelledby="settings-title">
          <h2 id="settings-title" className="font-semibold">
            設定
          </h2>
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="よく使う設定">
            {presets.map((p) => (
              <button
                key={p.key}
                type="button"
                role="radio"
                aria-checked={preset?.key === p.key}
                onClick={() => setSettings(p.settings)}
                className={`rounded-lg border px-3 py-2 text-left ${preset?.key === p.key ? 'border-amber bg-raised' : 'border-line'}`}
              >
                <span className="block font-semibold">{p.label}</span>
                <span className="block text-xs text-mute">{p.note}</span>
              </button>
            ))}
          </div>

          <details className="rounded-lg border border-line px-3 py-2" open={!preset}>
            <summary className="min-h-9 cursor-pointer py-1">細かく決める{preset ? '' : '（いまはプリセットと違う設定）'}</summary>
            <div className="space-y-3 pt-2">
              <Field label="座標の基準">
                <Chips
                  value={settings.referenceSpace}
                  options={spaces}
                  onChange={(v) => setSettings({ ...settings, referenceSpace: v })}
                />
              </Field>
              <Toggle
                label="カメラ画像を受け取る（camera-access）"
                checked={settings.cameraAccess}
                onChange={(on) => setSettings(withCameraAccess(settings, on))}
              />
              <Field label="同期の読み出し（AR で撮るは 45ms ごと）">
                <Chips
                  value={settings.scoreMs}
                  disabled={!settings.cameraAccess}
                  options={scoreChoices.map((v) => ({ value: v, label: v ? `${v}ms` : '無し' }))}
                  onChange={(v) => setSettings({ ...settings, scoreMs: v })}
                />
              </Field>
              <Field label="写真の読み出し（JPEG まで）">
                <Chips
                  value={settings.photoMs}
                  disabled={!settings.cameraAccess}
                  options={photoChoices.map((v) => ({ value: v, label: v ? `${v}ms` : '無し' }))}
                  onChange={(v) => setSettings({ ...settings, photoMs: v })}
                />
              </Field>
              <Toggle
                label="深度（depth-sensing）で中央までの距離を出す"
                checked={settings.depth}
                onChange={(on) => setSettings(withDepth(settings, on))}
              />
              <Toggle
                label="深度で点を積む（撮りながら形を作る。サーバーを使わない）"
                checked={settings.depthCloud}
                onChange={(on) => setSettings(withDepth(settings, settings.depth || on, on))}
              />
              <Toggle
                label="面や特徴点に当てる（hit-test）"
                checked={settings.hitTest}
                onChange={(on) => setSettings({ ...settings, hitTest: on })}
              />
              <Toggle
                label="目印をアンカーで貼り付ける（anchors）"
                checked={settings.anchors}
                onChange={(on) => setSettings({ ...settings, anchors: on })}
              />
            </div>
          </details>

          {supported === false && <p className="text-bad">この端末・ブラウザでは AR を使えません。</p>}
          {notice && <p className="text-bad">{notice}</p>}
          <Button variant="primary" className="w-full" onClick={start} disabled={supported !== true || active}>
            この設定で始める
          </Button>
        </section>

        {runs.length > 0 && (
          <section className="space-y-3" aria-labelledby="runs-title">
            <h2 id="runs-title" className="font-semibold">
              結果
            </h2>
            {runs.map((r) => (
              <RunCard key={r.key} run={r} onRetry={() => upload(r.key, r.log)} />
            ))}
          </section>
        )}
      </main>

      {/* AR の上に重ねる画面の根。AR の間はブラウザが全画面に広げる。 */}
      <div ref={root}>
        {active && (
          <ArCheckHud
            state={state}
            actual={actual}
            onActual={setActual}
            onClose={() => ctl.current?.end()}
            onStart={() => ctl.current?.setStart()}
            onMeasure={() => ctl.current?.measure(actual)}
            onMarker={() => ctl.current?.placeMarker()}
            onClearCloud={() => ctl.current?.clearCloud()}
          />
        )}
      </div>
    </div>
  );
}

function RunCard({ run, onRetry }: { run: Run; onRetry: () => void }) {
  const { summary: s, segments, settings } = run.log;
  const download = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(run.log)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `ar-check-${run.log.startedAt.replace(/[:.]/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const facts: [string, string][] = [
    ['時間', `${s.durationSeconds} 秒・平均 ${s.averageFps} fps・詰まり ${s.longGaps} 回`],
    ['見失い', `${s.lostCount} 回・${s.lostSeconds} 秒・リセット ${s.resets} 回`],
    ['高さの幅', `${s.heightRange.toFixed(2)} m`],
    ['道のり', `${s.pathLength.toFixed(2)} m（揺れ込み ${s.rawPathLength.toFixed(2)} m）`],
    ['速さ', `最高 ${s.maxSpeed} m/s・飛び ${s.jumps} 回`],
  ];
  if (s.readbackMs != null || s.photoMs != null) {
    facts.push(['読み出し', `同期 ${s.readbackMs ?? '—'} ms・写真 ${s.photoMs ?? '—'} ms`]);
  }
  return (
    <article className="space-y-2 rounded-lg border border-line bg-panel px-3 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-semibold">{run.label}</h3>
        <span className="text-xs text-mute">
          {settings.referenceSpace}・{run.log.features.join(' ')}
        </span>
      </div>
      <dl className="tabular grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        {facts.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-mute">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {segments.length > 0 ? (
        <ul className="tabular space-y-0.5 text-xs">
          {segments.map((g, i) => (
            <li key={i}>{describeSegment(g)}</li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-mute">区間は測っていません。</p>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {run.upload.kind === 'sending' && <span className="text-xs text-mute">送っています…</span>}
        {run.upload.kind === 'sent' && <span className="text-xs text-ok">送りました（{run.upload.id}）</span>}
        {run.upload.kind === 'failed' && (
          <>
            <span className="text-xs text-bad">{run.upload.message}</span>
            <Button onClick={onRetry}>もう一度送る</Button>
          </>
        )}
        <button type="button" onClick={download} className={buttonClass('secondary', 'ml-auto')}>
          <DownloadIcon />
          端末に保存
        </button>
      </div>
    </article>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-xs text-mute">{label}</p>
      {children}
    </div>
  );
}

function Chips<T extends string | number>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-1.5" role="radiogroup">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`min-h-9 rounded-full border px-3 text-xs disabled:opacity-40 ${value === o.value ? 'border-amber bg-raised font-semibold' : 'border-line'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex min-h-9 cursor-pointer items-center gap-2">
      <input type="checkbox" className="size-4 accent-amber" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}
