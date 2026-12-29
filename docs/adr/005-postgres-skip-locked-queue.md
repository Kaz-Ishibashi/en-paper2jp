# ADR-005: ジョブキューに Redis ではなく PostgreSQL `SKIP LOCKED` を採用

- **ステータス**: 採用 (Accepted)
- **日付**: 2026-12-28

## 背景
研究室オンプレサーバー上で数名〜十数名が同時に論文PDFをアップロードする際、GPU推論（vLLM / Docling）が無制限に並列実行されると VRAM OOM で落ちるリスクがある。

## 決定
Redis / Celery などの別ミドルウェアを増やさず、**PostgreSQL の `translation_jobs` テーブルを単一Pythonワーカーが `SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1` でポーリング** し、1件ずつ直列処理する構成から開始する。

- 起動時にクラッシュ残留の `parsing`/`translating` ジョブを `queued` へ復旧する。
- 進捗（`progress_current`, `progress_total`, `stage_message`）をDBへ逐次更新し、フロントエンドから2秒間隔ポーリングで表示する。

## 結果・トレードオフ
- **利点**: コンテナ数を最小化でき、論文レコード作成とジョブ投入を単一DBトランザクションで原子的に実行できる。
- **制約**: 将来ワーカーを数十台規模へスケールアウトしたり、秒未満のリアルタイムPushが必要になった場合は、Redis + Pub/Sub / SSE への移行を検討する。
