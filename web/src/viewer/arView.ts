// AR で見る: 出来上がったメッシュを、撮った場所で実物に重ねて見比べる（スマホの AR、WebXR / ARCore）。
//
// 流れ:
//   ready     カメラの映像が見えている。「重ねる」を押すと、その瞬間のカメラ画像を位置合わせ（VPS）に送る
//   checking  照合中。経過秒数と目安（前回かかった秒数）をメーターで見せる。使うのは押した瞬間の写真と向きなので、
//             その場に居れば、待つ間に向きを変えてよい
//   overlay   重なった。メッシュを、写真を撮った瞬間のカメラから見た形でぴったり重ねる。透かして実物と見比べられる
//   failed    見つからなかった・断られた。理由とやり直し方を見せる
//
// 重ねた後の追い方は 2 つから選ぶ（画面の上で切り替える。切り替えたら重ね直す）:
//
//   vps（照合で追う）  AR の「向き」だけを使い、メッシュをカメラの位置に対して固定する。裏で照合を繰り返して
//                      合わせ直す（下の「合わせ直し」）。AR の位置（移動）が狂う端末・場所でも重なる。
//                      実機の記録で、AR の位置が 40 秒の撮影で 18m 以上飛んでいた（向きは 1.5° 以内で合っていた）ための方式。
//   ar（AR で追う）    照合は押したときの 1 回だけ。以後は AR の位置と向きでそのまま追い、アンカーで現実に貼り付ける。
//                      AR の位置が正しければ、歩き回っても重なったまま（AR の検証 /ar-check で確かめられる）。
//                      大きさ（地図の 1 が何メートルか）は、記録（AR で撮ったときの実寸）があればそれ。無ければ、
//                      押した瞬間に画面の中央付近の 5 本の光線を面や特徴点に当て（hit test）、同じ光線を地図でのカメラから
//                      メッシュに当てた距離との比の中央値にする（estimateScale）。当たらなければ重ねられない。
//
// 合わせ直し（vps）: AR の向き（ジャイロ）も少しずつずれる（実機で、重ねた直後は合っていたのが、じわじわずれた）。
// 重なった後は、前の照合が返るたびに次の写真を送り、見つかったら新しい重ね方へ blendMs かけて寄せる。
// 前回分かった位置といまの向きを手がかりに付け、近くの地図の写真とだけ照合させる。手がかり付きで続けて見つからなければ、
// ときどき手がかり無しで照合する。回転が maxAutoTurnDeg より大きく変わる結果は取り違えとみなして使わない。
// 端末を速く回している間は、写真がぶれるので送らない。
//
// どちらも、送る写真の画角（AR の投影行列から求めたもの）を付ける。サーバーは地図のカメラとも比べて確かな方を採る。
// 物を囲んで撮ったスキャンは、撮ったカメラの輪の内側だけを残す（背景の膜が画面を覆わないように）。
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { LocalizeOptions, LocalizeResult, SceneInfo } from '../api/types';
import { createAnchorKeeper } from '../capture/arAnchor';
import { cameraImageOf, makeGrabber } from '../capture/arCamera';
import { fit, frameFromVideoFrame, releaseFrame } from '../capture/frames';
import {
  blendPose,
  intrinsicsFromProjection,
  mapForward,
  poseMatrix,
  poseTurnDegrees,
  snapshotPose,
  surfaceScale,
  type Quat,
  type SnapshotPose,
  type Vec3,
} from '../resume/arAlign';
import { cameraDistance, cropMesh, keepFraction } from './arModel';
import { unlit } from './materials';

export type ArViewPhase = 'loading' | 'ready' | 'checking' | 'overlay' | 'failed';

/** 重ねた後の追い方。vps: 照合で追う（向きだけ使う）、ar: AR で追う（照合 1 回）。 */
export type ArViewMode = 'vps' | 'ar';

export interface ArViewState {
  phase: ArViewPhase;
  mode: ArViewMode;
  /** 照合を始めてからの秒数と、目安の秒数（前回かかった時間）。 */
  checkingSeconds: number;
  expectedSeconds: number;
  /** 重ねた結果（一致した特徴点の数）。 */
  matches: number | null;
  /** 見つからなかった・失敗したときの説明。 */
  failure: string | null;
  /** メッシュを透かして実物と見比べている。 */
  seeThrough: boolean;
  /** メッシュを読み込めなかった・カメラ画像を受け取れない等、続けられない問題。 */
  error: string | null;
  /** 重なった後、裏で合わせ直しの照合をしている（vps）。 */
  realigning: boolean;
  /** 最後に合わせた（重ねた・合わせ直した）ときからの秒数。重なっていなければ null。 */
  sinceFixSeconds: number | null;
  /** 合わせ直しが続けてうまくいかなかった回数（0 なら直近は合わせ直せている）。 */
  realignMisses: number;
  /** 大きさの説明（ar。「1 = 0.83 m（面に当てて）」など）。 */
  scaleNote: string | null;
  /** 直近の照合の方式（resident・cli）と、かかった秒数。 */
  engine: string | null;
  lastSeconds: number | null;
}

export interface ArViewController {
  /** いまのカメラ画像で重ねる（重ねた後なら重ね直す）。 */
  align(): void;
  /** 追い方を切り替える（重ねていたら外して、重ね直しを待つ）。 */
  setMode(mode: ArViewMode): void;
  /** メッシュを透かす・戻す。 */
  toggleSeeThrough(): void;
  /** AR を閉じる。 */
  end(): void;
}

const stateIntervalMs = 100;
/** 透かすときの不透明度。 */
const seeThroughOpacity = 0.45;
/** 照合に送る画像の長辺（画素）。サーバーの特徴抽出も 1600px に縮めるので、それ以上は送らない。 */
const queryEdge = 1600;
/** 前回の照合にかかった秒数を覚えておく場所（目安に使う）。手がかり無しの照合（押したとき）だけ数える。 */
const expectedKey = 'ar.localizeSeconds';
/** 合わせ直しで、新しい重ね方へ寄せるのにかける時間（ミリ秒）。 */
const blendMs = 600;
/** 合わせ直しの照合が返ってから、次を送るまでの間（ミリ秒）。 */
const autoGapMs = 300;
/** 合わせ直しが通信やサーバーの問題で失敗したとき、次を送るまでの間（ミリ秒）。 */
const autoErrorGapMs = 5000;
/** 合わせ直しで、これより大きく回る結果は取り違えとみなす（度）。ジャイロのずれは 1 回の照合の間にここまで溜まらない。 */
const maxAutoTurnDeg = 20;
/** これより速く端末を回している間は、合わせ直しの写真を送らない（度/秒）。 */
const steadyDegPerSec = 40;
/** 手がかり付きで続けて見つからなかったとき、何回に 1 回を手がかり無しにするか。 */
const fullEvery = 3;
/** 押したときの照合が「処理中」で断られたら、この間をおいて送り直す（裏の合わせ直しを止めた直後に起こる）。 */
const busyRetryMs = 2500;
const busyGiveUpMs = 45000;
/** 大きさを測る光線（視点の座標。-z が前）。中央と、上下左右に 8°。 */
const scaleRays: Vec3[] = [
  [0, 0, -1],
  ...[
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ].map(([x, y]): Vec3 => {
    const a = THREE.MathUtils.degToRad(8);
    return [x! * Math.sin(a), y! * Math.sin(a), -Math.cos(a)];
  }),
];

/** 押した瞬間に、光線を面や特徴点に当てた結果（AR の座標の向きと、当たった所までの距離）。 */
interface SurfaceHit {
  dir: Vec3;
  dist: number;
}

/**
 * AR で見始める。利用者の操作（タップ）の中で、ほかの await より先に呼ぶこと。
 * @param localize 位置合わせ（スキャンの地図に対して写真 1 枚の位置を求める）
 */
export async function startArView(opts: {
  overlay: HTMLElement;
  meshUrl: string;
  info: SceneInfo;
  /** 風景モードで撮ったスキャン（切り抜かない）。 */
  scene?: boolean;
  /** 最初の追い方。 */
  mode: ArViewMode;
  localize: (image: Blob, signal: AbortSignal, opts: LocalizeOptions) => Promise<LocalizeResult>;
  onState: (s: ArViewState) => void;
  onEnded: () => void;
}): Promise<ArViewController> {
  const xr = navigator.xr;
  if (!xr) throw new Error('この端末では AR を使えません。');
  const sessionPromise = xr.requestSession('immersive-ar', {
    // camera-access: 重ねる瞬間のカメラ画像を位置合わせに送るのに要る。
    requiredFeatures: ['local', 'camera-access', 'dom-overlay'],
    // hit-test: AR で追うときに大きさを測る。anchors: AR で追うときに現実に貼り付ける。無くても照合で追うは使える。
    optionalFeatures: ['hit-test', 'anchors'],
    domOverlay: { root: opts.overlay },
  } as XRSessionInit);
  const gltfPromise = new GLTFLoader().loadAsync(opts.meshUrl);
  gltfPromise.catch(() => {}); // 失敗は下で扱う

  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local');

  let session: XRSession;
  try {
    session = await sessionPromise;
  } catch (err) {
    renderer.dispose();
    throw new Error(
      err instanceof DOMException && err.name === 'NotSupportedError'
        ? 'この端末では重ねられません（AR のカメラ画像を受け取れません）。'
        : 'AR を始められませんでした。',
    );
  }
  await renderer.xr.setSession(session);
  const refSpace = renderer.xr.getReferenceSpace()!;
  const grab = makeGrabber(renderer);
  const hitSources = await requestScaleHitSources(session);
  const keeper = createAnchorKeeper();

  // ---- 3D の表示 ----
  //   root   vps: 毎フレーム、AR のカメラの位置へ動かす（メッシュをカメラの位置に対して固定する）
  //          ar:  アンカーの補正（AR が位置の推定を直した分）を掛ける
  //   inner  地図の座標 → AR の座標（poseMatrix。vps はカメラの位置を原点に、ar は押したときのカメラの位置に置く）
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const root = new THREE.Group();
  root.matrixAutoUpdate = false;
  const inner = new THREE.Group();
  inner.matrixAutoUpdate = false;
  root.add(inner);
  root.visible = false;
  scene.add(root);

  let mode: ArViewMode = opts.mode;
  let phase: ArViewPhase = 'loading';
  let seeThrough = false;
  let error: string | null = null;
  let failure: string | null = null;
  let matches: number | null = null;
  let scaleNote: string | null = null;
  let engine: string | null = null;
  let lastSeconds: number | null = null;
  let ended = false;
  let lastState = 0;
  let model: GLTF | null = null;
  /** 次のフレームで「押したとき」の照合を送る。 */
  let alignRequested = false;
  /** 押したときの照合が「処理中」で断られた。この時刻に送り直す。 */
  let manualRetryAt = Infinity;
  let checkStart = 0;
  let now = 0;
  /** 送っている照合（押したとき・裏の合わせ直し）と、それを止めるもの。 */
  let inFlight: 'manual' | 'auto' | null = null;
  let abort: AbortController | null = null;
  /** いま描いている重ね方と、合わせ直しで寄せている途中なら、その始めと終わり。 */
  let pose: SnapshotPose | null = null;
  let blendFrom: SnapshotPose | null = null;
  let blendTo: SnapshotPose | null = null;
  let blendStart = 0;
  /** ar: 押したときの AR のカメラの位置（地図でのカメラの位置をここに置く）と、求めた大きさ。vps では null。 */
  let placedAt: Vec3 | null = null;
  let arScale = 1;
  /** 次の合わせ直しを送ってよい時刻。 */
  let autoAt = Infinity;
  /** 合わせ直しが続けて見つからなかった回数（手がかりを外す目安）と、何であれうまくいかなかった回数（画面用）。 */
  let autoNotFound = 0;
  let autoFailures = 0;
  let lastFixAt = 0;
  /** 前のフレームの AR のカメラの向き（端末を回す速さを測る）。 */
  const prevQuat = new THREE.Quaternion();
  const quat = new THREE.Quaternion();
  let prevT = -1;
  const materials: THREE.MeshBasicMaterial[] = [];
  let expectedSeconds = readExpected();

  // vps の縮尺: 実物大が分かっていればそれ。無ければ「撮ったカメラから被写体まで 1m」とする（見た目には影響しない。
  // 小さすぎて描画の手前の限界（近くの面が切れる）に掛からないための値）。
  const orbit = cameraDistance(opts.info) ?? (opts.info.radius > 0 ? opts.info.radius : 1);
  const recorded = opts.info.metersPerUnit && opts.info.metersPerUnit > 0 ? opts.info.metersPerUnit : null;
  const vpsScale = recorded ?? 1 / orbit;

  const emit = (force = false) => {
    const t = performance.now();
    if (!force && t - lastState < stateIntervalMs) return;
    lastState = t;
    opts.onState({
      phase,
      mode,
      checkingSeconds: phase === 'checking' ? Math.max(0, (now - checkStart) / 1000) : 0,
      expectedSeconds,
      matches,
      failure,
      seeThrough,
      error,
      realigning: inFlight === 'auto',
      sinceFixSeconds: phase === 'overlay' && lastFixAt > 0 ? Math.max(0, (now - lastFixAt) / 1000) : null,
      realignMisses: autoFailures,
      scaleNote: mode === 'ar' ? scaleNote : null,
      engine,
      lastSeconds,
    });
  };

  /** いまの重ね方を inner に書く。 */
  function drawPose(p: SnapshotPose) {
    if (placedAt) poseMatrix(p, arScale, placedAt, inner.matrix);
    else poseMatrix(p, vpsScale, undefined, inner.matrix);
    inner.matrixWorldNeedsUpdate = true;
  }

  /** すぐにこの重ね方にする（押したときの照合）。 */
  function setPose(next: SnapshotPose) {
    pose = next;
    blendFrom = blendTo = null;
    drawPose(next);
  }

  /** この重ね方へ少しずつ寄せる（合わせ直し）。 */
  function blendToPose(next: SnapshotPose) {
    if (!pose) return setPose(next);
    blendFrom = pose;
    blendTo = next;
    blendStart = now;
  }

  function updateBlend(t: number) {
    if (!blendFrom || !blendTo) return;
    const k = Math.min(1, Math.max(0, (t - blendStart) / blendMs));
    if (k >= 1) {
      setPose(blendTo);
      return;
    }
    pose = blendPose(blendFrom, blendTo, k * k * (3 - 2 * k));
    drawPose(pose);
  }

  /** 重ねていたものを外し、「重ねる」を待つ（追い方を切り替えた・重ね直す）。 */
  function unplace() {
    if (inFlight === 'auto') {
      abort?.abort();
      abort = null;
      inFlight = null;
    }
    autoAt = Infinity;
    root.visible = false;
    pose = null;
    blendFrom = blendTo = null;
    placedAt = null;
    keeper.clear();
  }

  gltfPromise
    .then((gltf) => {
      if (ended) return;
      gltf.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        const m = unlit(mesh.material) as THREE.MeshBasicMaterial;
        mesh.material = m;
        materials.push(m);
      });
      // 物を囲んで撮ったスキャンは、撮ったカメラの輪の内側だけを残す。
      if (!opts.scene) cropMesh(gltf.scene, new THREE.Vector3(...opts.info.center), keepFraction * orbit);
      inner.add(gltf.scene);
      model = gltf;
      phase = 'ready';
      emit(true);
    })
    .catch(() => {
      error = 'メッシュを読み込めませんでした。';
      emit(true);
    });

  /** そのフレームで、大きさを測る光線を面や特徴点に当てる。 */
  function readHits(frame: XRFrame, camPos: THREE.Vector3): SurfaceHit[] {
    const out: SurfaceHit[] = [];
    for (const source of hitSources) {
      const hit = frame.getHitTestResults(source)[0]?.getPose(refSpace);
      if (!hit) continue;
      const p = hit.transform.position;
      const d = new THREE.Vector3(p.x, p.y, p.z).sub(camPos);
      const dist = d.length();
      if (dist > 0.05) {
        d.divideScalar(dist);
        out.push({ dir: [d.x, d.y, d.z], dist });
      }
    }
    return out;
  }

  /**
   * 大きさ（地図の 1 が何メートルか）を、同じ光線で測った 2 つの距離の比から求める（当たらなければ null）。
   * 地図側は、地図でのカメラの位置から、AR の光線を地図の向きに直した光線をメッシュに当てる。
   * メッシュは inner の下にあり、いまの変換が掛かっているので、光線をその変換で移して当て、距離を地図の単位に戻す。
   */
  function estimateScale(p: SnapshotPose, hits: SurfaceHit[]): number | null {
    if (!model || hits.length === 0) return null;
    scene.updateMatrixWorld(true);
    const world = model.scene.matrixWorld;
    const worldScale = new THREE.Vector3().setFromMatrixScale(world).x;
    if (!(worldScale > 0)) return null;
    const toMap = p.rotation.clone().invert();
    const origin = p.camera.clone().applyMatrix4(world);
    const raycaster = new THREE.Raycaster();
    // 裏から当たる面も数える（簡易メッシュは面の向きがそろっていないことがある）。
    const sides = materials.map((m) => m.side);
    for (const m of materials) m.side = THREE.DoubleSide;
    const ratios: number[] = [];
    try {
      for (const h of hits) {
        const dir = new THREE.Vector3(...h.dir).applyQuaternion(toMap).transformDirection(world);
        raycaster.set(origin, dir);
        const first = raycaster.intersectObject(model.scene, true)[0];
        if (first) ratios.push(h.dist / (first.distance / worldScale));
      }
    } finally {
      materials.forEach((m, i) => (m.side = sides[i]!));
    }
    return surfaceScale(ratios);
  }

  /**
   * いまのフレームのカメラ画像と AR の向きで、位置合わせに送る。
   * @param kind   manual: 押したとき（手がかり無し。結果ですぐ重ねる）。auto: 重なった後の合わせ直し（vps。手がかり付き。少しずつ寄せる）
   * @param retry  押したときの照合を「処理中」で断られて送り直す（メーターの経過秒数を続ける）
   */
  function sendSnapshot(frame: XRFrame, view: XRView, kind: 'manual' | 'auto', retry = false) {
    const image = cameraImageOf(renderer, view);
    if (!image) {
      if (kind === 'manual') {
        failure = 'カメラの画像を受け取れませんでした。もう一度押してください。';
        phase = 'failed';
        emit(true);
      } else {
        autoAt = now + autoErrorGapMs;
      }
      return;
    }
    const t = view.transform;
    const arPos: Vec3 = [t.position.x, t.position.y, t.position.z];
    const arQuat: Quat = [t.orientation.x, t.orientation.y, t.orientation.z, t.orientation.w];
    const sentMode = mode;
    // 大きさを測る光線は、写真と同じフレームで当てる（ar で、記録の実寸が無いときに使う）。
    const hits = kind === 'manual' && sentMode === 'ar' ? readHits(frame, new THREE.Vector3(...arPos)) : [];
    // 送る写真の画角（送る写真は長辺 queryEdge に縮める）。
    const sent = fit(image.width, image.height, queryEdge);
    const localizeOpts: LocalizeOptions = { camera: intrinsicsFromProjection(view.projectionMatrix, sent.width, sent.height) };
    // 合わせ直しは、前回分かった位置といまの向きを手がかりにする。続けて見つからないときは、ときどき地図全体と照合する。
    if (kind === 'auto' && pose && autoNotFound % fullEvery !== fullEvery - 1) {
      localizeOpts.near = { position: [pose.camera.x, pose.camera.y, pose.camera.z], forward: mapForward(pose, arQuat) };
    }
    if (kind === 'manual') {
      if (!retry) checkStart = now;
      phase = 'checking';
      failure = null;
      emit(true);
    }
    inFlight = kind;
    const controller = new AbortController();
    abort = controller;
    void (async () => {
      let bitmap: ImageBitmap | undefined;
      try {
        bitmap = await grab.snapshot(image.tex, image.width, image.height, queryEdge);
        const shot = await frameFromVideoFrame(bitmap, new Date().toISOString());
        releaseFrame(shot);
        const result = await opts.localize(shot.blob, controller.signal, localizeOpts);
        if (ended || controller.signal.aborted || sentMode !== mode) return;
        engine = result.engine ?? null;
        lastSeconds = result.durationMs > 0 ? result.durationMs / 1000 : null;
        if (kind === 'manual' && result.durationMs > 0) {
          expectedSeconds = Math.round(result.durationMs / 1000);
          writeExpected(expectedSeconds);
        }
        const { position, forward, down } = result;
        const next = result.localized && position && forward && down ? snapshotPose({ position, forward, down }, arQuat) : null;
        if (kind === 'auto') {
          // 見つからない・回り過ぎ（取り違え）なら今の重ね方のまま、次を送る。
          if (!next || (pose && poseTurnDegrees(pose, next) > maxAutoTurnDeg)) {
            autoNotFound += 1;
            autoFailures += 1;
            autoAt = now + autoGapMs;
            emit(true);
            return;
          }
          blendToPose(next);
        } else {
          if (!next) {
            matches = null;
            failure = '見つかりませんでした。撮ったときと同じ所から、撮ったものが大きく写るように向けて、もう一度押してください。';
            phase = 'failed';
            emit(true);
            return;
          }
          if (sentMode === 'ar' && !placeForAr(next, arPos, hits)) {
            phase = 'failed';
            emit(true);
            return;
          }
          setPose(next);
          root.visible = true;
          phase = 'overlay';
        }
        matches = result.matches;
        lastFixAt = now;
        autoNotFound = 0;
        autoFailures = 0;
        // AR で追うときは、照合は押したときの 1 回だけ。
        autoAt = mode === 'vps' ? now + autoGapMs : Infinity;
        emit(true);
      } catch (err) {
        if (ended || controller.signal.aborted) return;
        const busy = err instanceof Error && /処理中|busy/.test(err.message);
        if (kind === 'auto') {
          autoFailures += 1;
          autoAt = now + autoErrorGapMs;
          emit(true);
          return;
        }
        // 裏の合わせ直しを止めた直後は、サーバーがまだそれを処理していて断られることがある。少し待って送り直す。
        if (busy && now - checkStart < busyGiveUpMs) {
          manualRetryAt = now + busyRetryMs;
          return;
        }
        failure = busy
          ? '別の位置合わせを処理中です。少し待ってからもう一度押してください。'
          : '照合できませんでした（通信やサーバーの問題）。もう一度押してください。';
        phase = 'failed';
        emit(true);
      } finally {
        bitmap?.close();
        if (abort === controller) {
          abort = null;
          inFlight = null;
        }
      }
    })();
  }

  /**
   * AR で追う: 大きさを決め、押したときのカメラの位置に置いて、アンカーで貼り付ける。
   * 大きさが分からなければ failure を書いて false。
   */
  function placeForAr(next: SnapshotPose, arPos: Vec3, hits: SurfaceHit[]): boolean {
    const measured = estimateScale(next, hits);
    const fmt = (s: number) => `1 = ${s >= 0.1 ? s.toFixed(2) : s.toPrecision(2)} m`;
    if (recorded) {
      arScale = recorded;
      scaleNote = `${fmt(recorded)}（撮ったときの記録）${measured ? `・面に当てて ${fmt(measured)}` : ''}`;
    } else if (measured) {
      arScale = measured;
      scaleNote = `${fmt(measured)}（面に当てて、${hits.length} 本）`;
    } else {
      failure =
        hits.length === 0
          ? '大きさを測れませんでした（面に当たりませんでした）。床や机、撮ったものの表面が画面の中央に写るように向けて、もう一度押してください。'
          : '大きさを測れませんでした（メッシュに当たりませんでした）。撮ったものが画面の中央に写るように向けて、もう一度押してください。';
      return false;
    }
    placedAt = arPos;
    keeper.anchor(new THREE.Vector3(...arPos));
    return true;
  }

  session.addEventListener('end', () => {
    ended = true;
    abort?.abort();
    renderer.setAnimationLoop(null);
    keeper.clear();
    for (const s of hitSources) s.cancel();
    grab.dispose();
    model?.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      const m = mesh.material as THREE.MeshBasicMaterial;
      m.map?.dispose();
      m.dispose();
    });
    renderer.dispose();
    opts.onEnded();
  });

  renderer.setAnimationLoop((t: number, frame?: XRFrame) => {
    if (!frame) return;
    now = t;
    const viewer = frame.getViewerPose(refSpace);
    if (viewer) {
      const view = viewer.views[0]!;
      const o = view.transform.orientation;
      quat.set(o.x, o.y, o.z, o.w);
      const turnRate = prevT >= 0 && t > prevT ? THREE.MathUtils.radToDeg(quat.angleTo(prevQuat)) / ((t - prevT) / 1000) : 0;
      prevQuat.copy(quat);
      prevT = t;
      if (alignRequested || t >= manualRetryAt) {
        const retry = !alignRequested;
        alignRequested = false;
        manualRetryAt = Infinity;
        sendSnapshot(frame, view, 'manual', retry);
      } else if (mode === 'vps' && phase === 'overlay' && inFlight === null && t >= autoAt && turnRate < steadyDegPerSec) {
        sendSnapshot(frame, view, 'auto');
      }
      updateBlend(t);
      if (placedAt) {
        // AR で追う: AR の座標に置いたまま。AR が位置の推定を直した分（アンカーの動き）だけ動かす。
        root.matrix.copy(keeper.update(frame, refSpace));
      } else {
        // 照合で追う: メッシュをカメラの位置に置く（AR の位置は狂いやすいので、位置の変化はそのまま打ち消す）。
        keeper.update(frame, refSpace);
        const p = view.transform.position;
        root.matrix.makeTranslation(p.x, p.y, p.z);
      }
      root.matrixWorldNeedsUpdate = true;
    }
    renderer.render(scene, camera);
    emit();
  });

  emit(true);

  return {
    align() {
      if (phase === 'loading' || phase === 'checking' || error) return;
      // 裏の合わせ直しは止める（押した瞬間の写真で、地図全体から探し直す）。
      unplace();
      // カメラ画像はフレームの中でしか取れないので、次のフレームで送る。
      alignRequested = true;
    },
    setMode(next: ArViewMode) {
      if (next === mode) return;
      mode = next;
      // 送っている照合（押したときのものも）は止め、新しい追い方で「重ねる」を待つ。
      abort?.abort();
      abort = null;
      inFlight = null;
      alignRequested = false;
      manualRetryAt = Infinity;
      unplace();
      if (phase !== 'loading') phase = 'ready';
      failure = null;
      emit(true);
    },
    toggleSeeThrough() {
      seeThrough = !seeThrough;
      for (const m of materials) {
        m.transparent = seeThrough;
        m.opacity = seeThrough ? seeThroughOpacity : 1;
        m.depthWrite = !seeThrough;
        m.needsUpdate = true;
      }
      emit(true);
    },
    end() {
      if (!ended) void session.end().catch(() => {});
    },
  };
}

/** 大きさを測る光線ごとに hit test を頼む（視点の座標の光線）。対応していなければ空。 */
async function requestScaleHitSources(session: XRSession): Promise<XRHitTestSource[]> {
  const request = session.requestHitTestSource?.bind(session);
  if (!request || typeof XRRay === 'undefined') return [];
  try {
    const viewer = await session.requestReferenceSpace('viewer');
    const sources = await Promise.all(
      scaleRays.map((d) => {
        const offsetRay = new XRRay({ x: 0, y: 0, z: 0, w: 1 }, { x: d[0], y: d[1], z: d[2], w: 0 });
        return request({ space: viewer, offsetRay, entityTypes: ['plane', 'point'] })
          ?.catch(() => request({ space: viewer, offsetRay }))
          .catch(() => undefined);
      }),
    );
    return sources.filter((s): s is XRHitTestSource => !!s);
  } catch {
    return [];
  }
}

function readExpected(): number {
  try {
    const v = Number(window.localStorage.getItem(expectedKey));
    return v > 0 ? v : 40;
  } catch {
    return 40;
  }
}

function writeExpected(seconds: number) {
  try {
    window.localStorage.setItem(expectedKey, String(seconds));
  } catch {
    // 覚えられなくても困らない（次も既定の目安を使う）。
  }
}
