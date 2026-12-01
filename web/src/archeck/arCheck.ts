// AR の検証: AR（WebXR / ARCore）が測るカメラの位置が、実際の動きと合っているかを確かめる。
//
// 前の記録（AR で撮ったスキャン 113 枚）では、AR の位置の高さが 40 秒で 1.4m → 7.6m に上がり、1 枚目の時点で
// 始めた所から 13.7m 離れていた。部屋の中の動きではありえない。原因の候補は
//   (1) この端末と場所（白い壁・暗さ）での ARCore そのものの精度
//   (2) このアプリの負荷（AR で撮るは 45ms ごとにカメラ画像を GPU から同期で読み出している）
//   (3) まだ見つけていないこのアプリの不具合
// で、設定（settings.ts）を変えて同じ歩き方をし、結果を比べて切り分ける。
//
// 画面で分かること:
//   追跡     見失った回数と時間（emulatedPosition）、座標の基準のリセット（reset イベント）、フレームの詰まり
//   位置     高さの変化と幅、歩いた道のり（と、手の揺れや位置のぶれも足した揺れ込みの道のり。measure.ts）、
//            速さの最大、1 フレームでの飛び
//   区間     始点（最初に位置が分かった所。「始点にする」で置き直せる）からの水平・上下の距離。
//            「ここまでを測る」で、床にメジャーで測った距離と比べる
//   中央まで 面や特徴点に当てた距離（hit test）と深度（depth-sensing）。メジャーで測った距離と比べる
//   目印     タップした所に置く。白い箱は座標に置いたまま、琥珀色の枠はアンカーに貼り付けたもの。
//            追跡が正しければ、歩き回っても両方とも実物の同じ所に留まる
//   点       深度で点を積む設定なら、深度を世界の座標に起こして 2cm の格子に積み、点群として描く（depthCloud.ts）。
//            撮りながら形が育つ（リアルタイムに形を作る方式の 1 つ目）。AR の位置がずれると二重・にじみになる
// 道の線は、カメラの通った所を 40cm 下げて描く（目の高さのままだと、線を真横から見て見えにくい）。
//
// 記録（0.1 秒ごとの位置と向き・出来事・区間・まとめ）は log() で取り出し、サーバーに送って調べる。
import * as THREE from 'three';
import { cameraImageOf, makeGrabber } from '../capture/arCamera';
import { createPlacer } from '../capture/arPlacement';
import { frameFromVideoFrame, releaseFrame } from '../capture/frames';
import { intrinsicsFromProjection } from '../resume/arAlign';
import { heightColor, sampleGrid, transformPoint, unprojectDepth, VoxelCloud } from './depthCloud';
import { FrameMeter, PathMeter, RecentAverage, segment, type Segment, type V3 } from './measure';
import type { ArCheckSettings } from './settings';

export interface ArCheckState {
  elapsedSeconds: number;
  tracking: boolean;
  lostCount: number;
  lostSeconds: number;
  resets: number;
  fps: number;
  worstGapMs: number;
  longGaps: number;
  /** 最初に位置が分かった所からの高さの変化（上が正）。 */
  heightChange: number | null;
  heightRange: number;
  /** 歩いた道のり（水平。手の揺れや位置の細かいぶれは入らない）。 */
  pathLength: number;
  /** 揺れ込みの道のり（毎フレームの動きをそのまま足したもの）。 */
  rawPathLength: number;
  maxSpeed: number;
  jumps: number;
  /** 始点から今までの区間（始点が無ければ null）。 */
  fromStart: Segment | null;
  hitDistance: number | null;
  depthDistance: number | null;
  /** 深度の状態（使えない理由や、深度画像の大きさ）。 */
  depthNote: string | null;
  /** カメラ画像の大きさ（受け取っていなければ null）。 */
  cameraImage: string | null;
  /**
   * 投影行列から求めた、カメラ画像の画角（画素）。位置合わせに送る画角と同じ求め方。
   * SfM が求めた焦点距離（例: 720×1600 で 1089）と比べると、送る画角が合っているかが分かる。
   */
  intrinsics: { fx: number; fy: number; cx: number; cy: number } | null;
  /** 同期の読み出し 1 回の時間と、写真の読み出し（JPEG まで）1 回の時間（ミリ秒、直近の平均）。 */
  readbackMs: number | null;
  photoMs: number | null;
  markerPlaced: boolean;
  /** 目印の、座標に置いた位置とアンカーの位置の差（メートル）。アンカーが無ければ null。 */
  anchorDrift: number | null;
  anchorNote: string | null;
  segments: Segment[];
  features: string[];
  /** 積んだ点の数（深度で点を積まないなら null）と、上限に達したか。 */
  cloudPoints: number | null;
  cloudFull: boolean;
  /** 毎フレームの処理で起きた最初の失敗（無ければ null）。 */
  loopError: string | null;
}

export interface ArCheckSample {
  /** 始めてからの時刻（ミリ秒）。 */
  t: number;
  p: number[];
  q: number[];
  /** 見失っている（位置は推測）。 */
  lost: boolean;
  hit: number | null;
  depth: number | null;
}

export interface ArCheckEvent {
  t: number;
  kind: 'lost' | 'found' | 'reset' | 'start' | 'measure' | 'marker' | 'anchor' | 'cloud-clear' | 'error' | 'end';
  [key: string]: unknown;
}

export interface ArCheckLog {
  version: 1;
  kind: 'ar-check';
  startedAt: string;
  userAgent: string;
  screen: { width: number; height: number; dpr: number };
  settings: ArCheckSettings;
  features: string[];
  depthUsage: string | null;
  depthDataFormat: string | null;
  /** DOM overlay（AR の上の画面）の状態。'screen' なら出ている。 */
  domOverlay: string | null;
  cameraImage: string | null;
  intrinsics: { fx: number; fy: number; cx: number; cy: number } | null;
  summary: {
    durationSeconds: number;
    averageFps: number;
    longGaps: number;
    lostCount: number;
    lostSeconds: number;
    resets: number;
    /** 歩いた道のり（水平、10cm ごと）。rawPathLength が無い記録（2026-12-01 より前）では揺れ込みの道のり。 */
    pathLength: number;
    rawPathLength: number;
    heightRange: number;
    maxSpeed: number;
    jumps: number;
    readbackMs: number | null;
    photoMs: number | null;
    cloudPoints: number | null;
    /** 毎フレームの処理で失敗した回数。 */
    loopErrors: number;
  };
  segments: Segment[];
  events: ArCheckEvent[];
  samples: ArCheckSample[];
}

export interface ArCheckController {
  /** いまのカメラの位置を始点にする。 */
  setStart(): void;
  /** 始点からいままでを測る。actual はメジャーで測った距離（メートル、元の場所に戻ったなら 0）。 */
  measure(actual: number): void;
  /** 照準（無ければ 1m 前）に目印を置く。 */
  placeMarker(): void;
  /** 積んだ点を消す。 */
  clearCloud(): void;
  end(): void;
  log(): ArCheckLog;
}

const stateIntervalMs = 100;
const sampleIntervalMs = 100;
const trailStepMeters = 0.05;
const trailMax = 6000;
const trailDrop = 0.4;
/** 照準が面に当たっていないとき、目印を置く前方の距離（メートル）。 */
const markerAhead = 1;
/** 深度から点を積む間隔（ミリ秒）と、1 回に読む格子（cloudGrid × cloudGrid）、積む距離の範囲（メートル）。 */
const cloudIntervalMs = 150;
const cloudGrid = 24;
const cloudNear = 0.2;
const cloudFar = 4;

const round = (v: number, digits = 4) => Math.round(v * 10 ** digits) / 10 ** digits;

interface StartOptions {
  overlay: HTMLElement;
  settings: ArCheckSettings;
  onState: (s: ArCheckState) => void;
  onEnded: (log: ArCheckLog) => void;
}

/**
 * AR の検証を始める。利用者の操作（タップ）の中で、ほかの await より先に呼ぶこと。
 * AR を始めた後の準備で失敗したら、AR を閉じてから理由つきで失敗する（閉じないと、カメラの映像だけで
 * 表示も操作も無い AR が残る）。
 */
export async function startArCheck(opts: StartOptions): Promise<ArCheckController> {
  const s = opts.settings;
  const xr = navigator.xr;
  if (!xr) throw new Error('この端末では AR を使えません。');
  const required: string[] = [s.referenceSpace, 'dom-overlay'];
  if (s.cameraAccess) required.push('camera-access');
  const optional: string[] = [];
  if (s.hitTest) optional.push('hit-test');
  if (s.anchors) optional.push('anchors');
  if (s.depth) optional.push('depth-sensing');
  const init: Record<string, unknown> = { requiredFeatures: required, optionalFeatures: optional, domOverlay: { root: opts.overlay } };
  if (s.depth) {
    init.depthSensing = {
      usagePreference: ['cpu-optimized'],
      dataFormatPreference: ['luminance-alpha', 'float32', 'unsigned-short'],
    };
  }
  const sessionPromise = xr.requestSession('immersive-ar', init as XRSessionInit);

  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType(s.referenceSpace as XRReferenceSpaceType);

  let session: XRSession;
  try {
    session = await sessionPromise;
  } catch (err) {
    renderer.dispose();
    throw new Error(
      err instanceof DOMException && err.name === 'NotSupportedError'
        ? `この設定では AR を始められませんでした（${[s.referenceSpace, s.cameraAccess ? 'camera-access' : ''].filter(Boolean).join('・')} に対応していない可能性があります）。`
        : 'AR を始められませんでした。',
    );
  }
  try {
    return await setUp(session, renderer, opts);
  } catch (err) {
    renderer.setAnimationLoop(null);
    void session.end().catch(() => {});
    renderer.dispose();
    throw new ArCheckSetupError(err instanceof Error ? err.message : String(err));
  }
}

/** セッションの値を読む。読むと例外になる値（その機能が有効でない等）は null にする。 */
export function readSessionValue(read: () => string | null | undefined): string | null {
  try {
    return read() ?? null;
  } catch {
    return null;
  }
}

/** AR を始めた後の準備で失敗した。 */
export class ArCheckSetupError extends Error {
  constructor(readonly detail: string) {
    super(`AR の準備で失敗しました（${detail}）。`);
  }
}

async function setUp(session: XRSession, renderer: THREE.WebGLRenderer, opts: StartOptions): Promise<ArCheckController> {
  const s = opts.settings;
  await renderer.xr.setSession(session);
  const space = renderer.xr.getReferenceSpace();
  if (!space) throw new Error('座標の基準を作れませんでした');
  const refSpace: XRReferenceSpace = space;
  const placer = s.hitTest ? await createPlacer(session) : null;
  const grab = s.cameraAccess ? makeGrabber(renderer) : null;
  const xs = session as XRSession & {
    enabledFeatures?: readonly string[];
    depthUsage?: string;
    depthDataFormat?: string;
    domOverlayState?: { type?: string } | null;
  };
  const features = [...(xs.enabledFeatures ?? [])];
  // depthUsage・depthDataFormat は、深度が有効でないセッションで読むと例外になる（Chrome。実機で「AR だけ」が
  // 始められなかった原因）。深度が有効なときだけ読み、それでも読めなければ null にする。
  const hasDepth = features.includes('depth-sensing');
  const depthUsage = hasDepth ? readSessionValue(() => xs.depthUsage) : null;
  const depthDataFormat = hasDepth ? readSessionValue(() => xs.depthDataFormat) : null;
  const domOverlay = readSessionValue(() => xs.domOverlayState?.type);
  const depthOn = s.depth && hasDepth && depthUsage === 'cpu-optimized';
  let depthNote: string | null = !s.depth
    ? null
    : !hasDepth
      ? '深度に対応していません'
      : depthUsage !== 'cpu-optimized'
        ? `深度は ${depthUsage ?? '不明'} のみ（読めません）`
        : null;
  const anchorsOn = s.anchors && features.includes('anchors');
  let anchorNote: string | null = s.anchors && !anchorsOn ? 'アンカーに対応していません' : null;

  // ---- 3D の表示 ----
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  if (placer) scene.add(placer.group);
  const trailPositions = new Float32Array(trailMax * 3);
  const trailGeometry = new THREE.BufferGeometry();
  trailGeometry.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
  trailGeometry.setDrawRange(0, 0);
  const trail = new THREE.Line(trailGeometry, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8 }));
  trail.frustumCulled = false;
  scene.add(trail);
  const startPole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.012, 0.012, 1.6, 12),
    new THREE.MeshBasicMaterial({ color: 0xf2a93b }),
  );
  startPole.visible = false;
  scene.add(startPole);
  const marker = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 0.08), new THREE.MeshBasicMaterial({ color: 0xffffff }));
  marker.visible = false;
  scene.add(marker);
  const anchorBox = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(0.12, 0.12, 0.12)),
    new THREE.LineBasicMaterial({ color: 0xf2a93b }),
  );
  anchorBox.visible = false;
  scene.add(anchorBox);
  const cloud = new VoxelCloud();
  const cloudGeometry = new THREE.BufferGeometry();
  const cloudPositions = new THREE.BufferAttribute(cloud.positions, 3);
  const cloudColors = new THREE.BufferAttribute(cloud.colors, 3);
  cloudPositions.setUsage(THREE.DynamicDrawUsage);
  cloudColors.setUsage(THREE.DynamicDrawUsage);
  cloudGeometry.setAttribute('position', cloudPositions);
  cloudGeometry.setAttribute('color', cloudColors);
  cloudGeometry.setDrawRange(0, 0);
  const cloudPoints = new THREE.Points(cloudGeometry, new THREE.PointsMaterial({ size: 0.015, vertexColors: true }));
  cloudPoints.frustumCulled = false;
  scene.add(cloudPoints);
  const grid = sampleGrid(cloudGrid);
  const cloudOn = s.depthCloud && depthOn;
  let lastCloud = -Infinity;

  // ---- 測る量 ----
  const startedAt = new Date().toISOString();
  const path = new PathMeter();
  const frames = new FrameMeter();
  const readMs = new RecentAverage();
  const photoAvg = new RecentAverage(10);
  const samples: ArCheckSample[] = [];
  const events: ArCheckEvent[] = [];
  const segments: Segment[] = [];
  let t0 = -1;
  let now = 0;
  let lastT = -1;
  let frameCount = 0;
  let tracking = false;
  let lostCount = 0;
  let lostMs = 0;
  let resets = 0;
  let origin: V3 | null = null;
  let current: V3 | null = null;
  let quat: number[] = [0, 0, 0, 1];
  let start: V3 | null = null;
  let lastTrail: V3 | null = null;
  let trailCount = 0;
  let hitDistance: number | null = null;
  let depthDistance: number | null = null;
  let cameraImage: string | null = null;
  let intrinsics: ArCheckState['intrinsics'] = null;
  let lastScore = -Infinity;
  let lastPhoto = -Infinity;
  let lastImageCheck = -Infinity;
  let photoBusy = false;
  let markerRequested = false;
  let anchor: XRAnchor | null = null;
  let anchorDrift: number | null = null;
  let lastSample = -Infinity;
  let lastState = 0;
  let ended = false;
  let loopError: string | null = null;
  let loopErrors = 0;
  const pos = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const fwd = new THREE.Vector3();

  const at = () => Math.round(now - Math.max(0, t0));
  const event = (kind: ArCheckEvent['kind'], extra: Record<string, unknown> = {}) => events.push({ t: at(), kind, ...extra });

  refSpace.addEventListener('reset', (ev) => {
    resets += 1;
    const tr = (ev as XRReferenceSpaceEvent).transform;
    event('reset', tr ? { offset: [tr.position.x, tr.position.y, tr.position.z].map((v) => round(v)) } : {});
  });

  const state = (): ArCheckState => ({
    elapsedSeconds: t0 >= 0 ? (now - t0) / 1000 : 0,
    tracking,
    lostCount,
    lostSeconds: lostMs / 1000,
    resets,
    fps: frames.fps,
    worstGapMs: frames.worstGapMs,
    longGaps: frames.longGaps,
    heightChange: origin && current ? current[1] - origin[1] : null,
    heightRange: path.heightRange,
    pathLength: path.length,
    rawPathLength: path.rawLength,
    maxSpeed: path.maxSpeed,
    jumps: path.jumps,
    fromStart: start && current ? segment(start, current, 0) : null,
    hitDistance,
    depthDistance,
    depthNote,
    cameraImage,
    intrinsics,
    readbackMs: readMs.value,
    photoMs: photoAvg.value,
    markerPlaced: marker.visible,
    anchorDrift,
    anchorNote,
    segments: [...segments],
    features,
    cloudPoints: cloudOn ? cloud.count : null,
    cloudFull: cloud.full,
    loopError,
  });

  const emit = (force = false) => {
    const t = performance.now();
    if (!force && t - lastState < stateIntervalMs) return;
    lastState = t;
    opts.onState(state());
  };

  /** 始点を置く（auto は、最初に位置が分かった所に自動で置いたもの）。 */
  function markStart(p: V3, auto: boolean) {
    start = p;
    startPole.position.set(p[0], p[1] - 0.8, p[2]);
    startPole.visible = true;
    event('start', { p: p.map((v) => round(v)), ...(auto ? { auto } : {}) });
  }

  function addTrail(p: V3) {
    if (lastTrail && Math.hypot(p[0] - lastTrail[0], p[1] - lastTrail[1], p[2] - lastTrail[2]) < trailStepMeters) return;
    lastTrail = p;
    if (trailCount >= trailMax) return;
    trailPositions.set([p[0], p[1] - trailDrop, p[2]], trailCount * 3);
    trailCount += 1;
    trailGeometry.setDrawRange(0, trailCount);
    trailGeometry.attributes.position!.needsUpdate = true;
  }

  type CpuDepth = { width: number; height: number; getDepthInMeters(x: number, y: number): number };

  /** そのフレームの深度（読めなければ null）。 */
  function depthOf(frame: XRFrame, view: XRView): CpuDepth | null {
    if (!depthOn) return null;
    try {
      const info = (frame as XRFrame & { getDepthInformation?: (v: XRView) => CpuDepth | undefined }).getDepthInformation?.(view);
      if (!info) return null;
      depthNote = `${depthDataFormat ?? ''} ${info.width}×${info.height}`.trim();
      return info;
    } catch (err) {
      depthNote = `深度を読めません（${err instanceof Error ? err.message : '不明'}）`;
      return null;
    }
  }

  /** 画面の中央までの深さ。 */
  function centerDepth(info: CpuDepth | null): number | null {
    if (!info) return null;
    try {
      const d = info.getDepthInMeters(0.5, 0.5);
      return d > 0 ? d : null;
    } catch {
      return null;
    }
  }

  /** 深度を世界の座標に起こして積む。 */
  function addCloud(info: CpuDepth, view: XRView) {
    if (cloud.full) return;
    const start = cloud.count;
    const proj = view.projectionMatrix;
    const pose = view.transform.matrix;
    const base = origin ? origin[1] : 0;
    for (const [u, v] of grid) {
      let d: number;
      try {
        d = info.getDepthInMeters(u, v);
      } catch {
        continue;
      }
      if (!(d >= cloudNear && d <= cloudFar)) continue;
      const w = transformPoint(pose, unprojectDepth(u, v, d, proj));
      // 高さで色を付ける（最初に位置が分かった所＝目の高さから、1.6m 下〜0.4m 上）。
      cloud.add(w, heightColor(w[1], base - 1.6, base + 0.4));
    }
    const added = cloud.count - start;
    if (added <= 0) return;
    for (const a of [cloudPositions, cloudColors]) {
      a.clearUpdateRanges();
      a.addUpdateRange(start * 3, added * 3);
      a.needsUpdate = true;
    }
    cloudGeometry.setDrawRange(0, cloud.count);
  }

  /** AR で撮るのと同じ負荷（カメラ画像の読み出し）をかける。 */
  function load(view: XRView, t: number) {
    if (!grab) return;
    const busy = s.scoreMs > 0 || s.photoMs > 0;
    // 読み出さない設定でも、カメラ画像の大きさは 1 秒に 1 回だけ確かめる。
    if (!busy && t - lastImageCheck < 1000) return;
    lastImageCheck = t;
    const image = cameraImageOf(renderer, view);
    if (!image) {
      cameraImage = null;
      return;
    }
    cameraImage = `${image.width}×${image.height}`;
    const k = intrinsicsFromProjection(view.projectionMatrix, image.width, image.height);
    intrinsics = { fx: round(k.fx, 1), fy: round(k.fy, 1), cx: round(k.cx, 1), cy: round(k.cy, 1) };
    if (s.scoreMs > 0 && t - lastScore >= s.scoreMs) {
      lastScore = t;
      const a = performance.now();
      grab.score(image.tex, image.width, image.height);
      readMs.push(performance.now() - a);
    }
    if (s.photoMs > 0 && !photoBusy && t - lastPhoto >= s.photoMs) {
      lastPhoto = t;
      photoBusy = true;
      const a = performance.now();
      grab.keepCandidate(image.tex, image.width, image.height, s.photoEdge);
      // AR で撮るのと同じく、読み出して JPEG にするまで。
      void grab
        .readCandidate()
        .then(async (bitmap) => {
          try {
            releaseFrame(await frameFromVideoFrame(bitmap, new Date().toISOString()));
          } finally {
            bitmap.close();
          }
          photoAvg.push(performance.now() - a);
        })
        .catch(() => {})
        .finally(() => {
          photoBusy = false;
        });
    }
  }

  function placeMarkerNow(frame: XRFrame) {
    const target =
      placer && placer.aiming && !placer.inAir ? placer.position() : pos.clone().add(fwd.clone().multiplyScalar(markerAhead));
    marker.position.copy(target);
    marker.visible = true;
    anchor?.delete();
    anchor = null;
    anchorDrift = null;
    anchorBox.visible = false;
    event('marker', { p: target.toArray().map((v) => round(v)), onSurface: !!placer?.aiming && !placer.inAir });
    const create = (frame as XRFrame & { createAnchor?: (pose: XRRigidTransform, space: XRSpace) => Promise<XRAnchor> }).createAnchor;
    if (!anchorsOn || !create) return;
    create
      .call(frame, new XRRigidTransform({ x: target.x, y: target.y, z: target.z }), refSpace)
      .then((a) => {
        if (ended) {
          a.delete();
          return;
        }
        anchor = a;
        anchorBox.visible = true;
        anchorNote = null;
        event('anchor', { ok: true });
      })
      .catch(() => {
        anchorNote = 'アンカーを作れませんでした';
        event('anchor', { ok: false });
      });
  }

  session.addEventListener('select', () => {
    markerRequested = true;
  });

  const buildLog = (): ArCheckLog => {
    const duration = t0 >= 0 ? (now - t0) / 1000 : 0;
    return {
      version: 1,
      kind: 'ar-check',
      startedAt,
      userAgent: navigator.userAgent,
      screen: { width: window.screen.width, height: window.screen.height, dpr: window.devicePixelRatio },
      settings: s,
      features,
      depthUsage,
      depthDataFormat,
      domOverlay,
      cameraImage,
      intrinsics,
      summary: {
        durationSeconds: round(duration, 1),
        averageFps: duration > 0 ? round(frameCount / duration, 1) : 0,
        longGaps: frames.longGaps,
        lostCount,
        lostSeconds: round(lostMs / 1000, 1),
        resets,
        pathLength: round(path.length, 3),
        rawPathLength: round(path.rawLength, 3),
        heightRange: round(path.heightRange, 3),
        maxSpeed: round(path.maxSpeed, 2),
        jumps: path.jumps,
        readbackMs: readMs.value === null ? null : round(readMs.value, 1),
        photoMs: photoAvg.value === null ? null : round(photoAvg.value, 1),
        cloudPoints: cloudOn ? cloud.count : null,
        loopErrors,
      },
      segments: segments.map((g) => ({
        actual: g.actual,
        straight: round(g.straight, 3),
        horizontal: round(g.horizontal, 3),
        vertical: round(g.vertical, 3),
      })),
      events: [...events],
      samples: [...samples],
    };
  };

  session.addEventListener('end', () => {
    ended = true;
    event('end');
    renderer.setAnimationLoop(null);
    anchor?.delete();
    placer?.dispose();
    grab?.dispose();
    trailGeometry.dispose();
    cloudGeometry.dispose();
    renderer.dispose();
    opts.onEnded(buildLog());
  });

  renderer.setAnimationLoop((t: number, frame?: XRFrame) => {
    if (!frame) return;
    try {
      if (t0 < 0) t0 = t;
      now = t;
      frameCount += 1;
      frames.push(t);
      const pose = frame.getViewerPose(refSpace);
      const trackingNow = !!pose && !pose.emulatedPosition;
      if (trackingNow !== tracking) {
        tracking = trackingNow;
        if (!tracking) lostCount += 1;
        event(tracking ? 'found' : 'lost');
      }
      if (!tracking && lastT >= 0) lostMs += t - lastT;
      lastT = t;

      if (pose) {
        const view = pose.views[0]!;
        const p = view.transform.position;
        const o = view.transform.orientation;
        pos.set(p.x, p.y, p.z);
        q.set(o.x, o.y, o.z, o.w);
        fwd.set(0, 0, -1).applyQuaternion(q);
        current = [p.x, p.y, p.z];
        quat = [o.x, o.y, o.z, o.w];
        if (tracking && !origin) {
          origin = current;
          // 始点は最初に位置が分かった所にしておく（押さなくても「始点から」の距離が出る）。
          if (!start) markStart(current, true);
        }
        path.add(t, current, tracking);
        if (tracking) addTrail(current);
        placer?.update(frame, refSpace, tracking ? { pos, quat: q, fwd } : null, t);
        hitDistance = placer?.hitDistance ?? null;
        const depth = depthOf(frame, view);
        depthDistance = centerDepth(depth);
        if (cloudOn && depth && tracking && t - lastCloud >= cloudIntervalMs) {
          lastCloud = t;
          addCloud(depth, view);
        }
        load(view, t);
        if (markerRequested) {
          markerRequested = false;
          if (tracking) placeMarkerNow(frame);
        }
        if (anchor) {
          const ap = frame.getPose(anchor.anchorSpace, refSpace);
          if (ap) {
            const a = ap.transform.position;
            anchorBox.position.set(a.x, a.y, a.z);
            anchorDrift = anchorBox.position.distanceTo(marker.position);
          }
        }
        if (t - lastSample >= sampleIntervalMs) {
          lastSample = t;
          samples.push({
            t: at(),
            p: current.map((v) => round(v)),
            q: quat.map((v) => round(v)),
            lost: !tracking,
            hit: hitDistance === null ? null : round(hitDistance, 3),
            depth: depthDistance === null ? null : round(depthDistance, 3),
          });
        }
      } else {
        placer?.update(frame, refSpace, null, t);
        hitDistance = null;
      }
      renderer.render(scene, camera);
      emit();
    } catch (err) {
      // 毎フレームの処理で失敗しても AR は続け、最初の 1 件を画面と記録に出す（黙って何も起きなくならないように）。
      loopErrors += 1;
      if (!loopError) {
        loopError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        event('error', { message: loopError });
      }
      emit();
    }
  });

  emit(true);

  return {
    setStart() {
      if (!current || !tracking) return;
      markStart(current, false);
      emit(true);
    },
    measure(actual: number) {
      if (!start || !current || !tracking) return;
      const g = segment(start, current, actual);
      segments.push(g);
      event('measure', { actual, horizontal: round(g.horizontal, 3), vertical: round(g.vertical, 3) });
      emit(true);
    },
    placeMarker() {
      markerRequested = true;
    },
    clearCloud() {
      cloud.clear();
      cloudGeometry.setDrawRange(0, 0);
      event('cloud-clear');
      emit(true);
    },
    end() {
      if (!ended) void session.end().catch(() => {});
    },
    log: buildLog,
  };
}
