import { Fragment, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DocumentAsset, DocumentBlock } from "@en-paper2jp/schema";
import { api, readApiError } from "../api/client";
import {
  buildAssetPlacementMap,
  type FigurePlacementMode,
} from "../lib/reader-helpers";
import { FigureCard } from "./FigureCard";
import { FigureModal } from "./FigureModal";
import { FormulaBlock, MathText } from "./MathText";

interface ReaderViewProps {
  paperId: string;
  onBack: () => void;
}

export function ReaderView({ paperId, onBack }: ReaderViewProps) {
  const [layout, setLayout] = useState<"side-by-side" | "interleaved">("side-by-side");
  const [langMode, setLangMode] = useState<"both" | "en" | "ja">("both");
  const [figureMode, setFigureMode] = useState<FigurePlacementMode>("anchored");
  const [showToc, setShowToc] = useState(true);
  const [modalAsset, setModalAsset] = useState<DocumentAsset | null>(null);

  const docQuery = useQuery({
    queryKey: ["paper-document", paperId],
    queryFn: async () => {
      const res = await api.api.papers[":id"].document.$get({
        param: { id: paperId },
      });
      if (!res.ok) throw new Error(await readApiError(res, "論文データの取得に失敗しました"));
      return (await res.json()).document;
    },
  });

  const doc = docQuery.data;

  const assetMap = useMemo(() => {
    const map = new Map<string, DocumentAsset>();
    if (!doc) return map;
    for (const a of doc.assets) map.set(a.id, a);
    return map;
  }, [doc]);

  const placement = useMemo(() => {
    if (!doc) return { afterBlock: new Map<string, DocumentAsset[]>(), trailing: [] as DocumentAsset[] };
    const bodyIds = new Set(doc.blocks.filter((b) => b.kind !== "reference").map((b) => b.id));
    return buildAssetPlacementMap(doc.assets, figureMode, bodyIds);
  }, [doc, figureMode]);

  function openAssetById(assetId: string) {
    const found = assetMap.get(assetId);
    if (found) setModalAsset(found);
  }

  function renderBlock(block: DocumentBlock) {
    if (block.id === "b_front") {
      return (
        <details
          className="references-box"
          id="b_front"
          style={{ margin: "0 0 1.25rem" }}
        >
          <summary>著者・所属・書誌情報（原文）</summary>
          <div
            style={{
              marginTop: "0.65rem",
              fontFamily: "var(--font-serif)",
              fontSize: "0.85rem",
              color: "var(--ink-muted)",
              whiteSpace: "pre-line",
              lineHeight: 1.6,
            }}
          >
            {block.source_en}
          </div>
        </details>
      );
    }

    if (block.kind === "heading") {
      const HeadingTag = block.level && block.level >= 2 ? "h3" : "h2";
      return (
        <section className="reader-block reader-block-heading" id={block.id}>
          <div className={`pair-grid ${layout === "interleaved" ? "interleaved" : ""} ${langMode !== "both" ? "single" : ""}`}>
            {langMode !== "ja" && (
              <div className="col-en">
                <HeadingTag>{block.source_en}</HeadingTag>
              </div>
            )}
            {langMode !== "en" && (
              <div className="col-ja">
                <HeadingTag>{block.target_ja || block.source_en}</HeadingTag>
              </div>
            )}
          </div>
        </section>
      );
    }

    if (block.kind === "formula") {
      return (
        <div className="reader-block block-formula-card" id={block.id}>
          <FormulaBlock latex={block.latex ?? block.source_en} />
        </div>
      );
    }

    if (block.kind === "code") {
      return (
        <div className="reader-block block-code-card" id={block.id}>
          <pre>
            <code>{block.source_en}</code>
          </pre>
        </div>
      );
    }

    const uniqueMentions = block.mentions.filter(
      (m, i, arr) => arr.findIndex((x) => x.asset_id === m.asset_id) === i,
    );

    return (
      <div className="reader-block" id={block.id}>
        <div className={`pair-grid ${layout === "interleaved" ? "interleaved" : ""} ${langMode !== "both" ? "single" : ""}`}>
          {langMode !== "ja" && (
            <div className="col-en">
              <p>
                <MathText
                  text={block.source_en}
                  mentions={block.mentions}
                  onOpenAsset={openAssetById}
                />
              </p>
            </div>
          )}
          {langMode !== "en" && (
            <div className="col-ja">
              <p>
                <MathText text={block.target_ja || block.source_en} />
                {uniqueMentions.length > 0 && (
                  <span className="cite-chip-row">
                    {uniqueMentions.map((m) => (
                      <button
                        key={m.asset_id}
                        type="button"
                        className="cite-chip"
                        onClick={() => openAssetById(m.asset_id)}
                      >
                        {m.label}
                      </button>
                    ))}
                  </span>
                )}
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (docQuery.isLoading) {
    return (
      <div className="reader-shell">
        <div className="workspace-container">
          <div className="empty-state">対訳ドキュメントを読み込み中...</div>
        </div>
      </div>
    );
  }

  if (docQuery.isError || !doc) {
    return (
      <div className="reader-shell">
        <div className="workspace-container">
          <button type="button" className="btn btn-sm" onClick={onBack} style={{ marginBottom: "1rem" }}>
            ← ライブラリに戻る
          </button>
          <div className="error-banner">
            {(docQuery.error as Error | null)?.message ?? "論文を読み込めませんでした。"}
          </div>
        </div>
      </div>
    );
  }

  const bodyBlocks = doc.blocks.filter((b) => b.kind !== "reference");
  const refBlocks = doc.blocks.filter((b) => b.kind === "reference");
  const tocSections = doc.sections.filter((s) => !s.is_references);

  return (
    <div className="reader-shell">
      <header className="reader-toolbar">
        <div className="reader-toolbar-inner">
          <div className="reader-toolbar-left">
            <button type="button" className="btn btn-sm" onClick={onBack}>
              ← 一覧
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setShowToc((v) => !v)}
            >
              目次
            </button>
            <span className="reader-doc-title">{doc.metadata.title_en}</span>
          </div>

          <div className="reader-controls">
            <div className="seg-group" role="group" aria-label="表示レイアウト">
              <button
                type="button"
                className={layout === "side-by-side" ? "active" : ""}
                onClick={() => setLayout("side-by-side")}
              >
                左右並列
              </button>
              <button
                type="button"
                className={layout === "interleaved" ? "active" : ""}
                onClick={() => setLayout("interleaved")}
              >
                上下交互
              </button>
            </div>

            <div className="seg-group" role="group" aria-label="言語切替">
              <button
                type="button"
                className={langMode === "both" ? "active" : ""}
                onClick={() => setLangMode("both")}
              >
                日英対訳
              </button>
              <button
                type="button"
                className={langMode === "en" ? "active" : ""}
                onClick={() => setLangMode("en")}
              >
                英語
              </button>
              <button
                type="button"
                className={langMode === "ja" ? "active" : ""}
                onClick={() => setLangMode("ja")}
              >
                日本語
              </button>
            </div>

            <div className="seg-group" role="group" aria-label="図表配置">
              <button
                type="button"
                className={figureMode === "anchored" ? "active" : ""}
                onClick={() => setFigureMode("anchored")}
              >
                言及箇所付近
              </button>
              <button
                type="button"
                className={figureMode === "original" ? "active" : ""}
                onClick={() => setFigureMode("original")}
              >
                元の出現順
              </button>
            </div>

            <a
              className="btn btn-primary btn-sm"
              href={`/api/papers/${paperId}/export.html`}
              download
            >
              HTML出力
            </a>
          </div>
        </div>
      </header>

      <div className={`reader-body ${showToc ? "" : "toc-hidden"}`}>
        {showToc && (
          <aside className="reader-toc" aria-label="目次">
            <div className="reader-toc-heading">Contents</div>
            {tocSections.length === 0 ? (
              <span style={{ fontSize: "0.8rem", color: "var(--ink-faint)" }}>目次なし</span>
            ) : (
              tocSections.map((sec) => (
                <a
                  key={sec.id}
                  href={`#${sec.block_id}`}
                  className={`toc-l${Math.min(3, sec.level)}`}
                >
                  {langMode === "en" ? sec.title_en : sec.title_ja || sec.title_en}
                </a>
              ))
            )}
          </aside>
        )}

        <main className="reader-main">
          <header className="reader-hero">
            <div className="reader-meta-line">
              <span>{doc.metadata.page_count} pages</span>
              <span>Parser: {doc.metadata.parser_backend}</span>
              <span>Translator: {doc.metadata.translation_model}</span>
              <span>
                {doc.metadata.translation_style === "plain" ? "だ・である調" : "です・ます調"}
              </span>
            </div>
            <h1>{doc.metadata.title_en}</h1>
            {doc.metadata.title_ja && (
              <p className="reader-hero-ja">{doc.metadata.title_ja}</p>
            )}
          </header>

          {(doc.metadata.abstract_en || doc.metadata.abstract_ja) && (
            <section className="reader-abstract">
              <div className="reader-abstract-tag">ABSTRACT / 要旨</div>
              <div className={`pair-grid ${layout === "interleaved" ? "interleaved" : ""} ${langMode !== "both" ? "single" : ""}`}>
                {langMode !== "ja" && (
                  <div className="col-en">
                    <p>
                      <MathText text={doc.metadata.abstract_en} />
                    </p>
                  </div>
                )}
                {langMode !== "en" && (
                  <div className="col-ja">
                    <p>
                      <MathText text={doc.metadata.abstract_ja || doc.metadata.abstract_en} />
                    </p>
                  </div>
                )}
              </div>
            </section>
          )}

          {bodyBlocks.map((block) => (
            <Fragment key={block.id}>
              {renderBlock(block)}
              {(placement.afterBlock.get(block.id) ?? []).map((asset) => {
                const hint =
                  figureMode === "anchored" && asset.first_mention_block_id
                    ? "言及箇所の直下に配置"
                    : "元の出現順";
                return (
                  <FigureCard
                    key={`${figureMode}-${asset.id}`}
                    paperId={paperId}
                    asset={asset}
                    langMode={langMode}
                    originHint={hint}
                    onInspect={setModalAsset}
                  />
                );
              })}
            </Fragment>
          ))}

          {placement.trailing.map((asset) => (
            <FigureCard
              key={`trail-${asset.id}`}
              paperId={paperId}
              asset={asset}
              langMode={langMode}
              originHint="末尾に配置"
              onInspect={setModalAsset}
            />
          ))}

          {refBlocks.length > 0 && (
            <details className="references-box" id="references">
              <summary>
                References（原文・翻訳対象外 / {refBlocks.length} 件）
              </summary>
              <ol className="references-list">
                {refBlocks.map((r) => (
                  <li key={r.id}>{r.source_en}</li>
                ))}
              </ol>
            </details>
          )}
        </main>
      </div>

      <FigureModal
        paperId={paperId}
        asset={modalAsset}
        onClose={() => setModalAsset(null)}
      />
    </div>
  );
}
