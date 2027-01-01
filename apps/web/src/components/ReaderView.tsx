import { Fragment, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  BlockAnnotation,
  DocumentAsset,
  DocumentBlock,
  HighlightColor,
  TranslationStyle,
} from "@en-paper2jp/schema";
import { api, readApiError } from "../api/client";
import {
  buildAssetPlacementMap,
  type FigurePlacementMode,
} from "../lib/reader-helpers";
import { FigureCard } from "./FigureCard";
import { FigureModal } from "./FigureModal";
import { FormulaBlock, MathText } from "./MathText";
import { NoteMarkdown } from "./NoteMarkdown";
import { RetranslateModal } from "./RetranslateModal";

interface ReaderViewProps {
  paperId: string;
  onBack: () => void;
}

const HL_COLORS: Array<{ value: HighlightColor; label: string }> = [
  { value: "none", label: "ハイライト解除" },
  { value: "yellow", label: "黄" },
  { value: "teal", label: "青緑" },
  { value: "rose", label: "桃" },
  { value: "blue", label: "青" },
];

export function ReaderView({ paperId, onBack }: ReaderViewProps) {
  const queryClient = useQueryClient();
  const [layout, setLayout] = useState<"side-by-side" | "interleaved">("side-by-side");
  const [langMode, setLangMode] = useState<"both" | "en" | "ja">("both");
  const [figureMode, setFigureMode] = useState<FigurePlacementMode>("anchored");
  const [showToc, setShowToc] = useState(true);
  const [showAnnotations, setShowAnnotations] = useState(true);
  const [modalAsset, setModalAsset] = useState<DocumentAsset | null>(null);
  const [retranslateOpen, setRetranslateOpen] = useState(false);
  const [retranslateError, setRetranslateError] = useState<string | null>(null);

  const [editingNoteBlockId, setEditingNoteBlockId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [retransBlockId, setRetransBlockId] = useState<string | null>(null);
  const [retransContext, setRetransContext] = useState("");
  const [blockJobs, setBlockJobs] = useState<Record<string, { jobId: string; message: string }>>({});
  const [blockErrors, setBlockErrors] = useState<Record<string, string>>({});

  const paperMetaQuery = useQuery({
    queryKey: ["paper-meta", paperId],
    queryFn: async () => {
      const res = await api.api.papers[":id"].$get({ param: { id: paperId } });
      if (!res.ok) throw new Error(await readApiError(res, "論文情報の取得に失敗しました"));
      return (await res.json()).paper;
    },
  });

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

  const annotationsQuery = useQuery({
    queryKey: ["paper-annotations", paperId],
    queryFn: async () => {
      const res = await api.api.papers[":id"].annotations.$get({
        param: { id: paperId },
      });
      if (!res.ok) throw new Error(await readApiError(res, "注釈の取得に失敗しました"));
      return (await res.json()).annotations;
    },
  });

  const glossariesQuery = useQuery({
    queryKey: ["glossaries"],
    queryFn: async () => {
      const res = await api.api.glossaries.$get();
      if (!res.ok) throw new Error(await readApiError(res, "用語集の取得に失敗しました"));
      return (await res.json()).glossaries;
    },
  });

  const saveAnnotationMutation = useMutation({
    mutationFn: async (input: { blockId: string; color: HighlightColor; noteMd: string }) => {
      const res = await api.api.papers[":id"].annotations[":blockId"].$put({
        param: { id: paperId, blockId: input.blockId },
        json: { color: input.color, noteMd: input.noteMd },
      });
      if (!res.ok) throw new Error(await readApiError(res, "メモ・ハイライトの保存に失敗しました"));
      return { blockId: input.blockId, data: await res.json() };
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["paper-annotations", paperId] });
    },
    onError: (err, vars) => {
      setBlockErrors((prev) => ({
        ...prev,
        [vars.blockId]: err instanceof Error ? err.message : "保存に失敗しました",
      }));
    },
  });

  const retranslatePaperMutation = useMutation({
    mutationFn: async (input: { translationStyle: TranslationStyle; glossaryId: string | null }) => {
      const res = await api.api.papers[":id"].retranslate.$post({
        param: { id: paperId },
        json: input,
      });
      if (!res.ok) throw new Error(await readApiError(res, "再翻訳の開始に失敗しました"));
      return res.json();
    },
    onSuccess: () => {
      setRetranslateOpen(false);
      setRetranslateError(null);
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      onBack();
    },
    onError: (err) => {
      setRetranslateError(err instanceof Error ? err.message : "再翻訳の開始に失敗しました");
    },
  });

  const retranslateBlockMutation = useMutation({
    mutationFn: async (input: { blockId: string; customContext: string }) => {
      const res = await api.api.papers[":id"].blocks[":blockId"].retranslate.$post({
        param: { id: paperId, blockId: input.blockId },
        json: input.customContext.trim()
          ? { customContext: input.customContext.trim() }
          : {},
      });
      if (!res.ok) throw new Error(await readApiError(res, "段落の再翻訳開始に失敗しました"));
      return { blockId: input.blockId, data: await res.json() };
    },
    onSuccess: ({ blockId, data }) => {
      setRetransBlockId(null);
      setRetransContext("");
      setBlockErrors((prev) => {
        const next = { ...prev };
        delete next[blockId];
        return next;
      });
      setBlockJobs((prev) => ({
        ...prev,
        [blockId]: { jobId: data.jobId, message: data.job.stageMessage },
      }));
    },
    onError: (err, vars) => {
      setBlockErrors((prev) => ({
        ...prev,
        [vars.blockId]: err instanceof Error ? err.message : "再翻訳の開始に失敗しました",
      }));
    },
  });

  // Poll active single-block retranslation jobs every 1 second.
  useEffect(() => {
    const entries = Object.entries(blockJobs);
    if (entries.length === 0) return;

    const timer = window.setInterval(() => {
      for (const [blockId, info] of entries) {
        void (async () => {
          try {
            const res = await api.api.jobs[":id"].$get({ param: { id: info.jobId } });
            if (!res.ok) return;
            const { job } = await res.json();
            if (job.status === "ready") {
              setBlockJobs((prev) => {
                const next = { ...prev };
                delete next[blockId];
                return next;
              });
              void queryClient.invalidateQueries({ queryKey: ["paper-document", paperId] });
            } else if (job.status === "failed") {
              setBlockJobs((prev) => {
                const next = { ...prev };
                delete next[blockId];
                return next;
              });
              setBlockErrors((prev) => ({
                ...prev,
                [blockId]: job.errorMessage ?? "段落の再翻訳に失敗しました",
              }));
            } else {
              setBlockJobs((prev) => ({
                ...prev,
                [blockId]: { jobId: info.jobId, message: job.stageMessage },
              }));
            }
          } catch {
            // Keep polling on transient network errors
          }
        })();
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [blockJobs, paperId, queryClient]);

  const doc = docQuery.data;
  const paperMeta = paperMetaQuery.data;
  const isOwner = paperMeta?.isOwner ?? false;

  const annotationMap = useMemo(() => {
    const map = new Map<string, BlockAnnotation>();
    for (const ann of annotationsQuery.data ?? []) {
      map.set(ann.blockId, ann);
    }
    return map;
  }, [annotationsQuery.data]);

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

  function handleColorPick(blockId: string, color: HighlightColor) {
    const existing = annotationMap.get(blockId);
    const nextColor = existing?.color === color ? "none" : color;
    setBlockErrors((prev) => {
      const next = { ...prev };
      delete next[blockId];
      return next;
    });
    saveAnnotationMutation.mutate({
      blockId,
      color: nextColor,
      noteMd: existing?.noteMd ?? "",
    });
  }

  function openNoteEditor(blockId: string) {
    const existing = annotationMap.get(blockId);
    setEditingNoteBlockId(blockId);
    setNoteDraft(existing?.noteMd ?? "");
    setRetransBlockId(null);
  }

  function saveNote(blockId: string) {
    const existing = annotationMap.get(blockId);
    saveAnnotationMutation.mutate(
      {
        blockId,
        color: existing?.color ?? "none",
        noteMd: noteDraft,
      },
      {
        onSuccess: () => {
          setEditingNoteBlockId(null);
        },
      },
    );
  }

  function renderBlockToolsAndNote(block: DocumentBlock) {
    const ann = annotationMap.get(block.id);
    const activeJob = blockJobs[block.id];
    const blockError = blockErrors[block.id];
    const isEditingNote = editingNoteBlockId === block.id;
    const isRetransOpen = retransBlockId === block.id;
    const canRetranslate = isOwner && !block.skip_translation;

    return (
      <>
        {showAnnotations && ann && ann.noteMd.trim() && !isEditingNote && (
          <aside className="block-note-card">
            <div className="block-note-head">
              <span className="block-note-label">研究メモ</span>
              <button
                type="button"
                className="block-tool-btn"
                onClick={() => openNoteEditor(block.id)}
              >
                編集
              </button>
            </div>
            <NoteMarkdown markdown={ann.noteMd} />
          </aside>
        )}

        <div className="block-tools">
          <div className="hl-swatches" role="group" aria-label="ハイライト色">
            {HL_COLORS.map((c) => {
              const isActive = (ann?.color ?? "none") === c.value && c.value !== "none";
              return (
                <button
                  key={c.value}
                  type="button"
                  className={`hl-dot hl-dot-${c.value} ${isActive ? "active" : ""}`}
                  title={c.label}
                  aria-label={`ハイライト: ${c.label}`}
                  onClick={() => handleColorPick(block.id, c.value)}
                />
              );
            })}
          </div>

          <button
            type="button"
            className="block-tool-btn"
            onClick={() => openNoteEditor(block.id)}
          >
            {ann?.noteMd.trim() ? "メモ編集" : "メモ"}
          </button>

          {canRetranslate && (
            <button
              type="button"
              className="block-tool-btn"
              disabled={Boolean(activeJob)}
              onClick={() => {
                setRetransBlockId(isRetransOpen ? null : block.id);
                setEditingNoteBlockId(null);
                setRetransContext("");
              }}
            >
              この段落を再翻訳
            </button>
          )}

          {activeJob && (
            <span className="block-tool-status">{activeJob.message || "再翻訳中..."}</span>
          )}
        </div>

        {blockError && <div className="block-tool-error">{blockError}</div>}

        {isEditingNote && (
          <div className="block-note-editor">
            <textarea
              className="textarea"
              rows={3}
              placeholder="Markdownメモを入力（例: - 重要ポイント / **強調** / `用語`）"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
            />
            <div className="block-editor-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setEditingNoteBlockId(null)}
              >
                キャンセル
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={saveAnnotationMutation.isPending}
                onClick={() => saveNote(block.id)}
              >
                {saveAnnotationMutation.isPending ? "保存中..." : "メモを保存"}
              </button>
            </div>
          </div>
        )}

        {isRetransOpen && (
          <div className="block-retranslate-bar">
            <input
              className="input"
              type="text"
              placeholder="追加指示・コンテキスト（任意、例: 臨床統計の表現で訳す）"
              value={retransContext}
              onChange={(e) => setRetransContext(e.target.value)}
            />
            <div className="block-editor-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setRetransBlockId(null)}
              >
                キャンセル
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={retranslateBlockMutation.isPending}
                onClick={() =>
                  retranslateBlockMutation.mutate({
                    blockId: block.id,
                    customContext: retransContext,
                  })
                }
              >
                {retranslateBlockMutation.isPending ? "送信中..." : "再翻訳を実行"}
              </button>
            </div>
          </div>
        )}
      </>
    );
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

    const ann = annotationMap.get(block.id);
    const hlAttr =
      showAnnotations && ann && ann.color !== "none" ? ann.color : undefined;
    const pinned =
      editingNoteBlockId === block.id ||
      retransBlockId === block.id ||
      Boolean(blockJobs[block.id]);

    if (block.kind === "heading") {
      const HeadingTag = block.level && block.level >= 2 ? "h3" : "h2";
      return (
        <section
          className={`reader-block reader-block-heading ${pinned ? "tools-pinned" : ""}`}
          id={block.id}
          data-highlight={hlAttr}
        >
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
          {renderBlockToolsAndNote(block)}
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
      <div
        className={`reader-block ${pinned ? "tools-pinned" : ""}`}
        id={block.id}
        data-highlight={hlAttr}
      >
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
        {!block.skip_translation && renderBlockToolsAndNote(block)}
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
            {paperMeta && (paperMeta.visibility === "lab" || !paperMeta.isOwner) && (
              <span className="owner-pill">共有 · {paperMeta.ownerName}</span>
            )}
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

            <button
              type="button"
              className={`toggle-pill ${showAnnotations ? "active" : ""}`}
              onClick={() => setShowAnnotations((v) => !v)}
            >
              メモ表示
            </button>

            {isOwner && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setRetranslateError(null);
                  setRetranslateOpen(true);
                }}
              >
                再翻訳
              </button>
            )}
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

      {paperMeta && (
        <RetranslateModal
          open={retranslateOpen}
          paperTitle={paperMeta.title}
          initialStyle={paperMeta.translationStyle}
          initialGlossaryId={paperMeta.glossaryId}
          glossaries={glossariesQuery.data ?? []}
          submitting={retranslatePaperMutation.isPending}
          error={retranslateError}
          onClose={() => setRetranslateOpen(false)}
          onSubmit={(input) => retranslatePaperMutation.mutate(input)}
        />
      )}
    </div>
  );
}
