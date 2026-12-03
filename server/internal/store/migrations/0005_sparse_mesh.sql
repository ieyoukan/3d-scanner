-- 既存の待機中・実行中のスキャンも、新しいワーカーが比較用メッシュを記録できるようにする。
UPDATE scan_steps AS step
SET position = position + 1
FROM scans
WHERE step.scan_id = scans.id AND scans.status IN ('queued', 'running') AND step.position > 0;

INSERT INTO scan_steps (scan_id, name, position, status)
SELECT id, 'sparse_mesh', 1, 'pending'
FROM scans
WHERE status IN ('queued', 'running')
ON CONFLICT (scan_id, name) DO NOTHING;
