// 「/」の画面。撮影 → 確認 → 送信 までを1ページで行う。
//
// このページが持つ状態は2つだけ:
//   frames  撮った写真の一覧（useFrames）
//   phase   いま「撮影」と「確認」のどちらを見ているか
//
// 送信が受け付けられたら /scans/<id> に移動する。以降の進行状況はそちらの画面が担当する。
//
// 撮るもの（上の切り替え）:
//   物    物を1つ囲んで撮る（既定）。AR はドームで撮れた方向を見せる
//   風景  歩きながら空間（部屋・庭・街並み）を撮る。写真の上限が多く（maxSceneImages）、サーバーは撮った順・
//         位置の近い写真だけを照合する。AR は歩いた道を見せ、その場で回る・速すぎるときに警告する
//   1枚でも撮ったら切り替えられない（1回の送信の写真は、同じ撮り方でそろえる）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Limits, ServerConfig } from '../api/types';
import { CaptureView } from '../capture/CaptureView';
import { FrameGallery } from '../capture/FrameGallery';
import { findBlurry } from '../capture/sharpness';
import { useFrames } from '../capture/useFrames';
import { usePreference } from '../capture/usePreference';
import { LivePreview } from '../live/LivePreview';
import { useLiveSession } from '../live/useLiveSession';
import { checkFrames } from '../capture/validation';
import { Button } from '../ui/Button';
import { BackIcon, GridIcon, InfoIcon } from '../ui/icons';
import { UploadPanel } from '../upload/UploadPanel';

type Phase = 'capture' | 'review';

interface Props {
  config: ServerConfig;
}

export function CapturePage({ config }: Props) {
  const [scene, setScene] = usePreference('capture.scene', false);
  // 撮りながら作る（撮った写真をその場で送り、サーバーで少しずつ形を作ってプレビューする）。
  const [liveOn, setLiveOn] = usePreference('capture.live', false);
  // 風景モードは写真の上限が多い。
  const limits = useMemo<Limits>(
    () => (scene ? { ...config.limits, maxImages: config.limits.maxSceneImages } : config.limits),
    [config.limits, scene],
  );
  const navigate = useNavigate();
  const { frames, add, remove, clear } = useFrames(limits.maxImages);
  // 写真の一覧が空になったら（送った・全部消した）、撮りながら作るの作業場所も作り直す。
  const [liveEpoch, setLiveEpoch] = useState(0);
  const hadFrames = useRef(false);
  useEffect(() => {
    if (frames.length > 0) hadFrames.current = true;
    else if (hadFrames.current) {
      hadFrames.current = false;
      setLiveEpoch((e) => e + 1);
    }
  }, [frames.length]);
  const live = useLiveSession(liveOn, liveEpoch);
  const livePanel =
    liveOn && live.view.started ? (
      <LivePreview view={live.view} />
    ) : (
      <LiveToggle on={liveOn} onChange={setLiveOn} />
    );
  const [phase, setPhase] = useState<Phase>('capture');
  // 送信中は撮影を止める（自動撮影が、送信中の一覧に写真を足さないように）。
  const [sending, setSending] = useState(false);
  const [showGuide, setShowGuide] = useState(false);

  // frames から計算できる値は state にせず、その場で求める（同じ情報を2か所に持つと食い違う）。
  // useMemo は「frames が変わったときだけ計算し直す」ための指定。
  const blurry = useMemo(() => findBlurry(frames), [frames]);
  const check = useMemo(
    () =>
      checkFrames(
        frames.map((f) => ({ id: f.id, bytes: f.blob.size })),
        blurry.size,
        limits,
      ),
    [frames, blurry, limits],
  );

  return (
    <div className="mx-auto flex h-dvh max-w-5xl flex-col">
      <header className="pad-safe-t flex items-center justify-between gap-3 px-4 pb-2">
        {phase === 'review' ? (
          <button type="button" onClick={() => setPhase('capture')} className="-ml-2 flex min-h-11 items-center gap-1 px-2 text-sm">
            <BackIcon />
            撮影に戻る
          </button>
        ) : (
          <>
            <h1 className="sr-only">3D Scanner</h1>
            <SubjectSwitch scene={scene} onChange={setScene} disabled={frames.length > 0 || sending} />
          </>
        )}
        <div className="-mr-2 flex items-center">
          <button
            type="button"
            onClick={() => setShowGuide(true)}
            className="flex min-h-11 items-center gap-1.5 px-2 text-sm text-mute"
          >
            <InfoIcon />
            撮り方
          </button>
          <Link to="/gallery" className="flex min-h-11 items-center gap-1.5 px-2 text-sm">
            <GridIcon />
            ギャラリー
          </Link>
        </div>
      </header>

      {/*
        狭い画面: phase に応じて撮影か確認のどちらか一方を表示する。
        広い画面（lg 以上）: 左に撮影、右に確認を並べて両方表示する。
        どちらの場合も CaptureView は消さずに hidden で隠すだけにする。
        消してしまうと、確認から戻るたびにカメラを起動し直すことになる。
      */}
      <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] lg:gap-4 lg:px-4 lg:pb-4">
        <div className={`min-h-0 overflow-hidden lg:block lg:rounded-xl lg:border lg:border-line ${phase === 'capture' ? '' : 'hidden'}`}>
          <CaptureView
            frames={frames}
            limits={limits}
            onAdd={add}
            onReview={() => setPhase('review')}
            paused={sending}
            scene={scene}
            onLiveFrame={liveOn ? (f) => live.push(f.blob) : undefined}
            livePanel={livePanel}
          />
        </div>

        <div className={`min-h-0 flex-col lg:flex ${phase === 'review' ? 'flex' : 'hidden'}`}>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3 lg:px-0">
            <FrameGallery frames={frames} blurry={blurry} onRemove={remove} />
            {frames.length > 0 && (
              <div className="mt-3 text-right">
                <button type="button" onClick={clear} className="min-h-11 px-2 text-sm text-mute underline underline-offset-4">
                  すべて削除
                </button>
              </div>
            )}
          </div>
          <div className="pad-safe-b border-t border-line bg-panel px-4 pt-3 lg:rounded-xl lg:border lg:pb-4">
            <UploadPanel
              frames={frames}
              check={check}
              limits={limits}
              retentionHours={config.retentionHours}
              keepCompleted={config.keepCompleted}
              pipeline={config.pipeline}
              onSendingChange={setSending}
              mode={scene ? 'scene' : 'object'}
              onCreated={(result) => {
                // 送信済みの写真はもう不要。メモリを空けてから移動する。
                clear();
                navigate(`/scans/${result.id}`);
              }}
            />
          </div>
        </div>
      </div>

      {showGuide && (
        <CaptureGuide minImages={limits.minImages} maxSceneImages={config.limits.maxSceneImages} onClose={() => setShowGuide(false)} />
      )}
    </div>
  );
}

/** 撮りながら作るの切り替え（映像の右上の小さなボタン）。 */
function LiveToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={`pointer-events-auto flex min-h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold ${
        on ? 'bg-amber text-ink' : 'bg-black/55 text-paper'
      }`}
    >
      <span className={`size-2 rounded-full ${on ? 'bg-ink' : 'border border-paper/80'}`} aria-hidden />
      撮りながら作る
    </button>
  );
}

/**
 * 撮るもの（物 / 風景）の切り替え。1枚でも撮ったら切り替えられない（写真の撮り方がそろわなくなるため）。
 */
function SubjectSwitch({ scene, onChange, disabled }: { scene: boolean; onChange: (scene: boolean) => void; disabled: boolean }) {
  const options = [
    { value: false, label: '物' },
    { value: true, label: '風景' },
  ];
  return (
    <div role="radiogroup" aria-label="撮るもの" className="flex rounded-lg bg-ink p-1">
      {options.map((o) => (
        <button
          key={o.label}
          type="button"
          role="radio"
          aria-checked={scene === o.value}
          disabled={disabled && scene !== o.value}
          onClick={() => onChange(o.value)}
          className={`min-h-9 rounded-md px-4 text-sm ${
            scene === o.value ? 'bg-panel font-semibold text-paper' : 'text-mute disabled:opacity-40'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** 撮り方の説明。なぜそう撮るのか（SfM の都合）を一言ずつ添える。 */
function CaptureGuide({ minImages, maxSceneImages, onClose }: { minImages: number; maxSceneImages: number; onClose: () => void }) {
  const tips: { title: string; why: string }[] = [
    {
      title: '部屋や庭など空間は「風景」で、横に歩きながら',
      why: `上の切り替えを「風景」にすると、写真を最大${maxSceneImages}枚まで撮れます。その場で向きだけ変えると奥行きが分からないので、撮りたい物から目を離さずに横へ歩きます。AR なら歩いた道が出て、その場で回ったり速すぎたりすると知らせます。遠くの山や空は立体になりません。`,
    },
    {
      title: 'AR なら、撮れた方向が色でわかる',
      why: '対応する Android では「AR」で撮れます。対象に合わせてタップすると半球が出て、撮れた方向が緑に、次に撮る方向が琥珀色になります。矢印の方へ回るだけです。',
    },
    {
      title: 'いちばん簡単なのは、動画で1周',
      why: '「動画」にして録画ボタンを押し、対象のまわりを歩きながら10〜30秒かけて1周したら止めるだけです。撮りながら1秒に3枚、ぶれの少ないコマを選んで写真にします。撮ってある動画を「動画を選ぶ」で使うこともできます。',
    },
    {
      title: '対象のまわりを、少しずつ移動しながら撮る',
      why: '同じ場所で向きだけ変えても奥行きは分かりません。カメラの位置が動くことで、立体の手掛かり（視差）が生まれます。',
    },
    {
      title: '隣の写真と7割ほど重ねる',
      why: '写真どうしで「同じ点」を見つけて位置を合わせます。重なりが少ないと、つながりが切れて失敗します。',
    },
    {
      title: '高さを変えて、もう1周',
      why: '上からと下からの写真があると、天面や側面の隠れた部分まで復元できます。',
    },
    {
      title: '光る面・透明な物・無地の壁は苦手',
      why: '見る角度で見た目が変わる面や、模様の無い面では「同じ点」を見つけられません。',
    },
    {
      title: 'ぶれないように、止まってから撮る',
      why: 'ぶれた写真からは輪郭が取れず、位置合わせに使えません。暗い場所は特に注意。',
    },
    {
      title: '「自動撮影」なら、バーに従うだけで撮れる',
      why: '横へ移動するとバーが伸び、いっぱいになって黄色に変わったら止めます。止まると自動で撮ります。撮り忘れや撮りすぎが減ります。',
    },
  ];
  return (
    <div role="dialog" aria-modal="true" aria-label="撮り方" className="fixed inset-0 z-20 flex flex-col bg-ink">
      <div className="pad-safe-t flex items-center justify-between px-4 pb-2">
        <h2 className="text-base font-semibold">撮り方</h2>
        <Button onClick={onClose}>閉じる</Button>
      </div>
      <div className="mx-auto w-full max-w-xl flex-1 overflow-y-auto px-4 pb-8">
        <p className="mb-5 text-sm text-mute">
          写真なら最低{minImages}枚、できれば20〜60枚。対象を中心に、円を描くように歩きながら撮るのが基本です。
        </p>
        <ol className="space-y-5">
          {tips.map((tip, i) => (
            <li key={tip.title} className="grid grid-cols-[1.75rem_1fr] gap-x-3">
              <span className="tabular row-span-2 pt-0.5 text-sm text-amber">{i + 1}</span>
              <p className="font-semibold">{tip.title}</p>
              <p className="text-sm text-mute">{tip.why}</p>
            </li>
          ))}
        </ol>
        <p className="mt-8 border-t border-line pt-4 text-sm text-mute">
          AR で撮る・AR で見るがずれるときは、
          <Link to="/ar-check" className="text-paper underline underline-offset-2">
            AR の検証
          </Link>
          で、AR が測る位置が実際の動きと合っているかを確かめられます。
        </p>
      </div>
    </div>
  );
}
