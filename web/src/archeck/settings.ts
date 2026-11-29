// AR の検証の設定。画面で切り替え、端末（localStorage）に覚える。
//
// 何を確かめるための設定か:
//   referenceSpace  座標の基準。local（始めた所が原点）・local-floor（床が y=0）・unbounded（広い範囲を歩く用）
//   cameraAccess    カメラ画像を受け取る（WebXR の camera-access）。AR で撮る・AR で見るは必ず使っている
//   scoreMs         カメラ画像を GPU から同期で読み出す間隔（0 で無し）。AR で撮るは 45ms ごとにしている
//   photoMs         写真の大きさで描いて非同期で読み出す間隔（0 で無し）。AR で撮るは区間ごと（だいたい 0.5 秒）
//   depth           深度（WebXR の depth-sensing）。画面の中央までの距離を出す
//   depthCloud      深度を世界の座標に起こして 2cm の格子に積み、点群として AR の中に描く（リアルタイムに形を作る方式の
//                   1 つ目。サーバーを使わない）。AR の位置がずれると、同じ物が二重・にじみになって見える
//   hitTest         面や特徴点に当てて、画面の中央までの距離を出す・目印を置く
//   anchors         目印をアンカーで貼り付け、AR の推定の直しでどれだけ動いたかを出す
// 上の 3 つ（cameraAccess・scoreMs・photoMs）を外したり付けたりして、AR の位置の狂いがこのアプリの負荷のせいかを切り分ける。
import { photoEdge } from '../capture/arCamera';

export type ReferenceSpace = 'local' | 'local-floor' | 'unbounded';

export interface ArCheckSettings {
  referenceSpace: ReferenceSpace;
  cameraAccess: boolean;
  scoreMs: number;
  photoMs: number;
  photoEdge: number;
  depth: boolean;
  depthCloud: boolean;
  hitTest: boolean;
  anchors: boolean;
}

/** AR で撮るときの同期の読み出しの間隔（capture/arSession.ts の scoreIntervalMs と同じ）。 */
export const captureScoreMs = 45;

export interface Preset {
  key: string;
  label: string;
  note: string;
  settings: ArCheckSettings;
}

const base: ArCheckSettings = {
  referenceSpace: 'local',
  cameraAccess: false,
  scoreMs: 0,
  photoMs: 0,
  photoEdge,
  depth: false,
  depthCloud: false,
  hitTest: true,
  anchors: true,
};

export const presets: Preset[] = [
  {
    key: 'plain',
    label: 'AR だけ',
    note: 'カメラ画像を使わない。ARCore そのものの精度',
    settings: base,
  },
  {
    key: 'view',
    label: 'AR で見ると同じ',
    note: 'カメラ画像を受け取る（ふだんは読み出さない）',
    settings: { ...base, cameraAccess: true },
  },
  {
    key: 'capture',
    label: 'AR で撮ると同じ',
    note: `${captureScoreMs}ms ごとに同期で読み出し、0.5 秒ごとに写真を読み出す`,
    settings: { ...base, cameraAccess: true, scoreMs: captureScoreMs, photoMs: 500 },
  },
];

export const defaultSettings = presets[0]!.settings;

/** 同期の読み出しの間隔の選択肢（0 は無し）。 */
export const scoreChoices = [0, 45, 100, 250];
/** 写真の読み出しの間隔の選択肢（0 は無し）。 */
export const photoChoices = [0, 250, 500, 1000];

const storageKey = 'arCheck.settings';

/** 覚えている設定を読む。壊れていたり項目が足りなければ、既定の値で埋める。 */
export function loadSettings(storage: Pick<Storage, 'getItem'> | null = safeStorage()): ArCheckSettings {
  try {
    const raw = storage?.getItem(storageKey);
    return raw ? normalize(JSON.parse(raw)) : defaultSettings;
  } catch {
    return defaultSettings;
  }
}

export function saveSettings(s: ArCheckSettings, storage: Pick<Storage, 'setItem'> | null = safeStorage()) {
  try {
    storage?.setItem(storageKey, JSON.stringify(s));
  } catch {
    // 覚えられなくても、この画面の間は使える。
  }
}

/** 値を確かめ、おかしなものは既定の値にする。 */
export function normalize(v: unknown): ArCheckSettings {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const bool = (k: keyof ArCheckSettings) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : (base[k] as boolean));
  const num = (k: keyof ArCheckSettings, min: number, max: number) => {
    const x = o[k];
    return typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max ? x : (base[k] as number);
  };
  const space = o.referenceSpace;
  return {
    referenceSpace: space === 'local' || space === 'local-floor' || space === 'unbounded' ? space : base.referenceSpace,
    cameraAccess: bool('cameraAccess'),
    scoreMs: num('scoreMs', 0, 5000),
    photoMs: num('photoMs', 0, 10000),
    photoEdge: num('photoEdge', 256, 4096),
    depth: bool('depth') || bool('depthCloud'),
    depthCloud: bool('depthCloud'),
    hitTest: bool('hitTest'),
    anchors: bool('anchors'),
  };
}

/** どのプリセットと同じか（どれとも違えば null）。 */
export function presetOf(s: ArCheckSettings): Preset | null {
  return presets.find((p) => JSON.stringify(p.settings) === JSON.stringify(s)) ?? null;
}

/** 点を積むには深度が要る。深度を切ったら点を積むのもやめる。 */
export function withDepth(s: ArCheckSettings, depth: boolean, cloud = s.depthCloud && depth): ArCheckSettings {
  return { ...s, depth: depth || cloud, depthCloud: cloud };
}

/** 読み出しはカメラ画像が無いとできない。カメラ画像を切ったら読み出しも無しにする。 */
export function withCameraAccess(s: ArCheckSettings, on: boolean): ArCheckSettings {
  return on ? { ...s, cameraAccess: true } : { ...s, cameraAccess: false, scoreMs: 0, photoMs: 0 };
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
