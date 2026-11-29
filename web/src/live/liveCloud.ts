// 撮りながら作る（ライブの SfM）の点群ファイル（GET /api/live/:id/points）を読む。
// 形はサーバーの live/livemap.py の write_points（リトルエンディアン）:
//   "LIVE" 4 バイト、版 uint32、点の数 N uint32、カメラの数 M uint32、上の向き float32×3、
//   点の位置 float32×3×N、点の色 uint8×3×N、カメラの位置 float32×3×M
export interface LiveCloud {
  version: number;
  /** 点の位置（x, y, z の並び）と色（r, g, b の並び、0〜255）。 */
  positions: Float32Array;
  colors: Uint8Array;
  /** 地図に入った写真のカメラの位置（撮った道）。 */
  cameras: Float32Array;
  /** 上の向き（地図の座標。写真の下方向の平均の逆）。 */
  up: [number, number, number];
}

const headerBytes = 4 + 4 * 3 + 4 * 3;

/** 読めなければ例外。 */
export function parseLiveCloud(buf: ArrayBuffer): LiveCloud {
  if (buf.byteLength < headerBytes) throw new Error('点群のファイルが短すぎます');
  const view = new DataView(buf);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== 'LIVE') throw new Error('点群のファイルの形が違います');
  const version = view.getUint32(4, true);
  const n = view.getUint32(8, true);
  const m = view.getUint32(12, true);
  const up: [number, number, number] = [view.getFloat32(16, true), view.getFloat32(20, true), view.getFloat32(24, true)];
  const need = headerBytes + n * 12 + n * 3 + m * 12;
  if (buf.byteLength < need) throw new Error('点群のファイルが途中で切れています');
  let at = headerBytes;
  // Float32Array は 4 バイト境界から始める必要がある。色（3 バイトずつ）の後ろは境界がずれうるので、写してから使う。
  const positions = new Float32Array(buf.slice(at, at + n * 12));
  at += n * 12;
  const colors = new Uint8Array(buf.slice(at, at + n * 3));
  at += n * 3;
  const cameras = new Float32Array(buf.slice(at, at + m * 12));
  return { version, positions, colors, cameras, up };
}
