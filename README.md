# en-paper2jp

英語の理工系・医療系論文PDFを **オンプレミス完結** で構造化解析・日英対訳化し、**Webリーダー上での快適な対訳閲覧** と **単一の自己完結型オフラインHTML出力** を提供する研究ワークベンチです。

---

## 背景・プロダクト仮説

従来の対訳PDFツール（Readable等）は「元の2段組み固定レイアウトをPDFのまま再現すること」に注力しているため、次の構造的課題があります。

1. 日英の文字量差によるレイアウト崩れ・実装および運用コストの増大
2. 本文中で `Fig. 2` や `Table 1` に言及している箇所から、実際の図表が別ページに離れて視線移動が大きい
3. 未公開プレプリントや医療系資料を外部クラウドLLM APIへ送信するセキュリティ・コンプライアンス上の懸念

**`en-paper2jp`** はこの前提を反転させます。

- 固定レイアウト再現をあえて手放し、共通中間表現 **`Document IR v1`** へ再構成
- 長い段落を文境界で適切な長さ（3〜5文・約160語目安）に自動分割し、日英の視線ズレを最小化
- **図表を本文中の初出言及ブロック直下へ自動配置**（2回目以降の言及はクリックでポップオーバー参照、元順への切替も可能）
- PFN のオープンウェイト翻訳特化モデル **`PLaMo 3 Translate`** を研究室GPUサーバー上の `vLLM` でホストし、**外部送信ゼロ・API課金ゼロ** を実現
- **Base64画像＋MathML内蔵の単一HTMLファイル** として出力し、完全オフラインでの閲覧・印刷・共有に対応

---

## アーキテクチャ

```mermaid
flowchart LR
    U["研究者ブラウザ"] --> W["apps/web<br/>React + Vite + TS<br/>(Nginx Proxy)"]
    W -->|"/api (Hono RPC)"| A["apps/api<br/>Hono (Node 22) + Drizzle<br/>HTML Exporter (MathML/Base64)"]
    A --> DB[("PostgreSQL 16<br/>users / papers / glossaries / jobs")]
    A --> ST[("Storage Volume<br/>PDF / PNG / Document IR")]
    Q["Python AI Worker<br/>apps/worker (SKIP LOCKED)"] -->|poll 1 job at a time| DB
    Q --> ST
    Q --> P["IBM Docling (MIT)<br/>Layout / Table / Formula / Figures"]
    Q -->|PFML3 Completions API| V["vLLM Server<br/>PLaMo 3 Translate"]
```

### モノレポ構成

| パス | 役割 | 主な技術 |
| :--- | :--- | :--- |
| `packages/schema` | 言語間契約（`document_ir.v1.json` / Zod型） | JSON Schema Draft 2020-12, Zod |
| `apps/api` | Control Plane（認証・CRUD・ジョブ投入・オフラインHTML出力） | Node.js 22, Hono, Drizzle ORM, PostgreSQL, KaTeX (MathML) |
| `apps/web` | 論文ライブラリ・用語集管理・日英対訳リーダーUI | React 19, Vite, TypeScript, TanStack Query, KaTeX, Vanilla CSS |
| `apps/worker` | Compute Plane（PDF解析・言及リンク・PLaMo 3翻訳ワーカー） | Python 3.12, `uv`, IBM Docling, Pydantic v2, psycopg, httpx |
| `docs/adr` | 技術選定理由書（Architecture Decision Records） | Markdown |

---

## 技術選定の要点

詳細な比較・トレードオフは [`docs/adr/`](docs/adr/) にまとめています。

- **リフロー型HTML対訳 > 固定レイアウト対訳PDF** ([ADR-001](docs/adr/001-reflowed-html-over-fixed-pdf.md))
- **Hono (TS) Control Plane + Python Compute Plane 分離** ([ADR-002](docs/adr/002-polyglot-hono-and-python-worker.md))
- **React + Vite (SPA) > Next.js (SSR)** ([ADR-003](docs/adr/003-vite-spa-over-nextjs.md))
- **IBM Docling (MIT) + PLaMo 3 Translate on vLLM** ([ADR-004](docs/adr/004-docling-and-plamo3-onprem.md))
- **PostgreSQL `FOR UPDATE SKIP LOCKED` 単一ワーカーキュー** ([ADR-005](docs/adr/005-postgres-skip-locked-queue.md))

---

## クイックスタート

### 1. GPUなしローカル開発 / デモ検証（Lightweight Parser + Mock翻訳）

```bash
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

ブラウザで `http://localhost:8080` を開き、アカウント登録 → 論文PDFアップロード → 対訳リーダー閲覧・HTML出力を試せます。

### 2. 研究室オンプレGPUサーバー本番構成（IBM Docling + vLLM + PLaMo 3 Translate）

NVIDIA GPU（VRAM 24GB以上推奨）と NVIDIA Container Toolkit が導入された環境で実行します。

```bash
cp .env.example .env
# 任意: vLLM の /v1 エンドポイントを保護する場合は .env に VLLM_API_KEY を設定してください
# VRAM 24GB: PLAMO_MODEL=pfnet/plamo-3-translate-8b-FP8 (デフォルト)
# VRAM 48GB+: PLAMO_MODEL=pfnet/plamo-3-translate-31b-W4A16

docker compose -f docker-compose.yml -f docker-compose.gpu.yml --profile gpu up -d --build
```

初回起動時は `vLLM` が Hugging Face から `PLaMo 3 Translate` の重みをダウンロードし（`hf_cache` ボリュームへ永続化）、`worker` が Docling モデルを初回取得します。

> **ライセンス注記**：`PLaMo 3 Translate` は **PLaMo Community License** の下で公開されており、研究・個人利用など非商用用途は無償・登録不要で利用できます。商利用を行う場合は公式ライセンス条件を確認してください。

### 3. ローカルテスト・開発コマンド

```bash
# TypeScript (schema / api / web)
pnpm install
docker compose up -d db
DATABASE_URL=postgres://paper2jp:paper2jp@localhost:5432/paper2jp pnpm db:migrate
pnpm typecheck
DATABASE_URL=postgres://paper2jp:paper2jp@localhost:5432/paper2jp pnpm test
pnpm build

# Python AI Worker
cd apps/worker
uv sync --extra dev
uv run ruff check .
uv run pytest -v
```

---

## パフォーマンスベンチマーク（25ページ実論文PDF）

Research Square 形式の 25 ページ STEM+医療系プレプリント PDF で実行時間を実測しました（測定環境: 4-core CPU VM / 15GB RAM / GPU なし）。

| 構成 | Parse | Post | Translate | 合計 | 1ページあたり |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `LightweightPdfParser` + `mock` | 3.21s | 0.04s | 0.01s | **3.25s** | 0.13s/p |
| IBM Docling (CPU, `formula_enrichment=false`, 初回/cold) | 78.20s | 0.04s | — | **78.26s** | 3.13s/p |
| IBM Docling (CPU, `formula_enrichment=false`, キャッシュ済/warm) | 68.01s | 0.04s | — | **68.06s** | 2.72s/p |
| IBM Docling (CPU, `formula_enrichment=true`) | >180s (4p) | — | — | **タイムアウト** | CPU 非推奨（GPU 専用） |

- **翻訳ワークロード内訳（25ページ Docling IR）**: 英語 **44,820 文字**（約 11,200 tokens）、API 呼び出し **238 回**（並列 131 回 @ `TRANSLATION_CONCURRENCY=4` + 履歴付き本文段落 107 回）、完全一致キャッシュで重複セル **27 回** 削減、前付け・参考文献等 **95 ブロック** スキップ
- **API レスポンス（25ページ Docling IR）**: `GET /api/papers/:id/document` **44 ms**（164 KB）、`GET /api/papers/:id/export.html` **110 ms**（1.65 MB、Base64 重複排除済み・外部 CDN ゼロ）
- **研究室 GPU サーバー想定所要時間（参考試算）**: `PLaMo 3 Translate 8B-FP8`（RTX 3090/4090 24GB、`vLLM --max-num-seqs 4`）+ Docling GPU 実行時 → **25 ページ級で約 2.5〜4 分** / **一般的な 10 ページ論文で約 1〜1.5 分**
- **Phase 2.5 高速化・体感待ち時間削減**: `docker-compose.gpu.yml` による Docling の GPU パススルー、`TableFormerMode.FAST`・`images_scale=1.5`、`ThreadPoolExecutor` によるセクション並列翻訳、タイトル・要旨・第1セクション先行フラッシュ（プログレッシブ閲覧）、および `file_sha256` 一致時の解析スキップ・同一条件での即時再利用に対応しています。

---

## ロードマップ

### Phase 1: MVP（実装済み）
- [x] メール＋パスワード認証（HttpOnly Cookie、`auth_identities` 分離で将来OAuth拡張可能）
- [x] 論文ライブラリ（アップロード、検索、タグ、お気に入り、リアルタイム進捗ポーリング）
- [x] 専門用語集（Glossary）CRUD + 理工系/医療系スターターテンプレート
- [x] Docling構造解析・長文段落分割・数式保護・図表言及箇所リンク・References折りたたみ
- [x] `PLaMo 3 Translate` PFML3クライアント（`context`・スライディング翻訳履歴・`glossary`・文体指定）
- [x] 日英対訳リーダー（左右並列/上下交互・言語切替・言及順/元順切替・KaTeX・図表モーダル・目次）
- [x] 単一自己完結型オフラインHTML出力（Base64画像＋MathML・外部CDNゼロ）
- [x] Docker Compose（`dev` / `gpu` プロファイル）& GitHub Actions CI & ADR整備

### Phase 2: 研究ワークフロー拡張（実装済み）
- [x] ブロック単位のカラーハイライト & Markdown研究メモ（`block_id` 固定、オフラインHTML出力＆ON/OFF切替対応）
- [x] 論文全体の再翻訳（IR再利用・`block_id` 維持）& 単一ブロック部分再翻訳（追加コンテキスト指定対応）
- [x] 研究室メンバー間の論文・用語集共有トグル（`private` / `lab`、所有者のみ編集・削除・再翻訳可能）
- [x] 25ページ実論文PDFによる処理時間ベンチマーク & 実データ回帰テスト

### Phase 2.5: ハードニング・リロード永続化・高速プログレッシブ翻訳（実装済み）
- [x] セキュリティ強化（CSRF/Origin 検証、非JSON `415`、`scrypt` 厳密検証・タイミング対策、Compose ループバック限定、外部 Google Fonts 廃止、HTML 出力 CSP）
- [x] 同時実行・障害耐性（アクティブジョブ部分一意インデックス＋`FOR UPDATE`、Heartbeat / Lease 回収、非破壊 `PATCH` 注釈、Worker Fail-Fast）
- [x] 高速化・先読み体験（Docling GPU override + `TableFormerMode.FAST`、セクション並列翻訳、第1セクション先行フラッシュ、`file_sha256` 即時再利用）
- [x] リロード・状態永続化（History API URL ルーティング、`localStorage` 表示設定、`sessionStorage` スクロール復元、失敗カード再試行、経過時間・滞留警告・完了トースト）
- [x] オフラインHTML品質改善（日本語のみ表示での数値セル保持、Base64 図表の重複排除、シングルパス安全な Markdown、数式の通貨/エスケープ `\$` 誤認回避）

### Phase 3A: 高速化・原典PDF参照・研究室運用（実装済み）
- [x] Docling `ThreadedPdfPipelineOptions`＋バッチサイズ最適化・`pypdfium2` 切替対応＋`vllm --gpu-memory-utilization` による VRAM 競合対策
- [x] 表セル・見出しの HTML タグまとめ翻訳（厳格検証＋個別フォールバック）＋動的 `max_tokens`・並列度引き上げ
- [x] 要旨先行フラッシュ＋導入セクションと他セクションの並列重複実行
- [x] 元PDFページ参照ドロワー（`GET /api/papers/:id/pdf`、各ブロックの `p.N` から原文確認）
- [x] 研究室運用ガード（`LAB_INVITE_CODE`・`ALLOWED_EMAIL_DOMAINS`・パスワード変更モーダル・`pnpm reset-password` CLI・キュー待ち順位表示）
- [x] 論文タイトル/タグ編集モーダル & 複数PDF一括アップロード

### Phase 3B: 研究ワークフロー強化・中断レジューム（実装済み）
- [x] 数式領域 PNG クロップフォールバック & `pypdf` によるスキャンPDF自動OCR判定（`DOCLING_AUTO_OCR`）
- [x] リーダー内キーワード検索（`/` ショートカット）& 注釈のみフィルタ（オフラインHTML対応）
- [x] ライブラリ全文検索（`pg_trgm`、本文・要旨・タグ・自分専用メモのみ）& ページネーション
- [x] Markdown（対訳全文 / ハイライト・メモ抜粋）出力・コピー & BibTeX コピー（`GET /export.md`・`GET /bibtex`）
- [x] 用語集 CSV/TSV 一括インポート（上書き更新）・エクスポート & リーダーからの即登録→再翻訳
- [x] 翻訳メモリ永続化・中断レジューム（`translation_memory`、関連用語集ハッシュによる差分無効化）

### Phase 4以降: 今後の拡張（予定）
- [ ] arXiv HTML 直接取り込み
- [ ] Google / GitHub OAuth ログイン対応 & GPU 実機（`vLLM` + `PLaMo 3 Translate`）ベンチマーク
