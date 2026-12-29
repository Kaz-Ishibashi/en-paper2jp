# ADR-002: Hono (TypeScript) Web API と Python AIワーカーのポリグロット分離

- **ステータス**: 採用 (Accepted)
- **日付**: 2026-12-28

## 背景
本システムは大きく2つの責務を持つ。
1. **Control Plane**: 認証、論文・用語集CRUD、ファイル配信、ジョブ管理、フロントエンドとの型安全なAPI連携、HTML出力
2. **Compute Plane**: IBM Docling による重いPDF解析、PyTorch/GPU処理、`PLaMo 3 Translate` 推論呼び出し

## 検討した選択肢
1. **FastAPI 統一**: 開発は速いが、フロントエンドとの型共有には OpenAPI 生成が必要。またWeb APIプロセスと重いAI依存関係が混在しやすい。
2. **Go (Echo/Chi) + Python Worker**: 高並行で分離も鮮明だが、TS/Go/Pythonの3言語となり個人開発・保守コストが増大。
3. **Hono (TS) + Python Worker（採用）**: 言語数をTS/Pythonの2つに抑えつつ、フロント〜API間で Hono RPC + Zod によるEnd-to-End型安全を実現し、重いPDF/GPU依存をPythonコンテナへ隔離できる。

## 決定
Control Plane を **Node.js 22 + Hono + Drizzle ORM**、Compute Plane を **Python 3.12 + uv** として分離し、両者のデータ契約は `packages/schema/document_ir.v1.json`（JSON Schema Draft 2020-12）で厳密に管理する。

## 結果・トレードオフ
- **利点**: フロントとAPIの型ズレをコンパイル時に検知でき、AIワーカーの依存関係（Docling / PyTorch）がWebサーバーの起動速度やメモリに影響しない。
- **制約**: TS（Zod）とPython（Pydantic）の2箇所でIRモデルを同期する必要がある（テストでJSON Schema検証を行うことでドリフトを防止）。
