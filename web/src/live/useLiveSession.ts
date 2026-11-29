// 撮りながら作るを React で使うためのフック。enabled の間だけ作業場所を使い、外れたら（撮影をやめた・
// 写真を送った・画面を閉じた）作業場所を消す。
import { useCallback, useEffect, useRef, useState } from 'react';
import { addLiveFrames, createLive, deleteLive, fetchLivePoints, fetchLiveStatus } from '../api/client';
import { LiveSession, type LiveView } from './liveSession';

const api = {
  create: createLive,
  add: (id: string, images: Blob[]) => addLiveFrames(id, images),
  status: (id: string) => fetchLiveStatus(id),
  points: (id: string) => fetchLivePoints(id),
  remove: deleteLive,
};

const empty: LiveView = { started: false, status: null, cloud: null, pending: 0, error: null };

/**
 * @param enabled  撮りながら作るを使うか
 * @param epoch    変わったら作業場所を作り直す（写真の一覧を空にしたとき）
 */
export function useLiveSession(enabled: boolean, epoch: number) {
  const [view, setView] = useState<LiveView>(empty);
  const session = useRef<LiveSession | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const s = new LiveSession(api, setView);
    session.current = s;
    return () => {
      s.dispose();
      session.current = null;
      setView(empty);
    };
  }, [enabled, epoch]);

  // 画面を閉じるときにも作業場所を消す（keepalive で届く）。
  useEffect(() => {
    const onHide = () => session.current?.dispose();
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  const push = useCallback((image: Blob) => session.current?.push(image), []);
  return { view, push };
}
