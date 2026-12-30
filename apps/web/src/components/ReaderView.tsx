import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  BlockAnnotation,
  DocumentAsset,
  DocumentBlock,
  HighlightColor,
  TranslationStyle,
} from "@en-paper2jp/schema";
import { api, downloadExportHtml, readApiError } from "../api/client";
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

const PREFS_STORAGE_KEY = "en_paper2jp_reader_prefs_v1";
const HL_COLORS: Array<{ value: HighlightColor; label: string }> = [
  { value: "none", label: "ハイライト解除" },
  { value: "yellow", label: "黄" },
  { value: "teal", label: "青緑" },
  { value: "rose", label: "桃" },
  { value: "blue", label: "青" },
];

interface ReaderPrefs {
  layout: "side-by-side" | "interleaved";
  langMode: "both" | "en" | "ja";
  figureMode: FigurePlacementMode;
  showToc: boolean;
  showAnnotations: boolean;
  includeNotesOnExport: boolean;
}

const DEFAULT_PREFS: ReaderPrefs = {
  layout: "side-by-side",
  langMode: "both",
  figureMode: "anchored",
  showToc: true,
  showAnnotations: true,
  includeNotesOnExport: true,
};

function loadReaderPrefs(): ReaderPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<ReaderPrefs>;
    return {
      layout: parsed.layout === "interleaved" ? "interleaved" : "side-by-side",
      langMode:
        parsed.langMode === "en" || parsed.langMode === "ja" ? parsed.langMode : "both",
      figureMode: parsed.figureMode === "original" ? "original" : "anchored",
      showToc: typeof parsed.showToc === "boolean" ? parsed.showToc : true,
      showAnnotations:
        typeof parsed.showAnnotations === "boolean" ? parsed.showAnnotations : true,
      includeNotesOnExport:
        typeof parsed.includeNotesOnExport === "boolean" ? parsed.includeNotesOnExport : true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function ReaderView({ paperId, onBack }: ReaderViewProps) {
  const queryClient = useQueryClient();
  const [prefs, setPrefs] = useState<ReaderPrefs>(() => loadReaderPrefs());
  const [modalAsset, setModalAsset] = useState<DocumentAsset | null>(null);
  const [retranslateOpen, setRetranslateOpen] = useState(false);
  const [retranslateError, setRetranslateError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [editingNoteBlockId, setEditingNoteBlockId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [retransBlockId, setRetransBlockId] = useState<string | null>(null);
  const [retransContext, setRetransContext] = useState("");
  const [trackedBlockJob, setTrackedBlockJob] = useState<{
    jobId: string;
    blockId: string;
  } | null>(null);
  const [blockErrors, setBlockErrors] = useState<Record<string, string>>({});
  const [pdfDrawerPage, setPdfDrawerPage] = useState<number | null>(null);
  const scrollRestoredRef = useRef(false);

  const { layout, langMode, figureMode, showToc, showAnnotations, includeNotesOnExport } = prefs;

  useEffect(() => {
    if (pdfDrawerPage === null) return;
    const onKey = (ev: KeyboardEvent) => {
      if (
        ev.key === "Escape" &&
        modalAsset === null &&
        !retranslateOpen &&
        editingNoteBlockId === null &&
        retransBlockId === null
      ) {
        setPdfDrawerPage(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pdfDrawerPage, modalAsset, retranslateOpen, editingNoteBlockId, retransBlockId]);

  function updatePref<K extends keyof ReaderPrefs>(key: K, value: ReaderPrefs[K]) {
    setPrefs((prev) => {
      const next = { ...prev, [key]: value };
      try {
        window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  }

  const paperMetaQuery = useQuery({
    queryKey: ["paper-meta", paperId],
    queryFn: async () => {
      const res = await api.api.papers[":id"].$get({ param: { id: paperId } });
      if (!res.ok) throw new Error(await readApiError(res, "論文情報の取得に失敗しました"));
      return (await res.json()).paper;
    },
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "queued" || status === "parsing" || status === "translating"
        ? 2500
        : false;
    },
  });

  const paperMeta = paperMetaQuery.data;
  const isDocReadable = Boolean(
    paperMeta &&
      (paperMeta.status === "ready" ||
        (paperMeta.status === "translating" && paperMeta.partialReady)),
  );

  const docQuery = useQuery({
    queryKey: ["paper-document", paperId],
    enabled: isDocReadable,
    retry: false,
    queryFn: async () => {
      const res = await api.api.papers[":id"].document.$get({
        param: { id: paperId },
      });
      if (!res.ok) throw new Error(await readApiError(res, "論文データの取得に失敗しました"));
      return res.json();
    },
    refetchInterval: (query) => (query.state.data?.partial ? 2500 : false),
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

  const isOwner = paperMeta?.isOwner ?? false;
  const isPartial = Boolean(docQuery.data?.partial);
  const doc = docQuery.data?.document;

  // Hydrate active single-block job from server metadata across reloads.
  useEffect(() => {
    const lj = paperMeta?.latestJob;
    if (
      lj &&
      lj.jobType === "block" &&
      lj.targetBlockId &&
      (lj.status === "queued" || lj.status === "parsing" || lj.status === "translating")
    ) {
      setTrackedBlockJob({ jobId: lj.id, blockId: lj.targetBlockId });
    }
  }, [paperMeta?.latestJob]);

  // Poll active single-block job via TanStack Query (no interval thrashing or zombie races).
  const blockJobQuery = useQuery({
    queryKey: ["job-poll", trackedBlockJob?.jobId],
    enabled: Boolean(trackedBlockJob?.jobId),
    retry: 2,
    queryFn: async () => {
      const res = await api.api.jobs[":id"].$get({
        param: { id: trackedBlockJob!.jobId },
      });
      if (!res.ok) {
        throw new Error(await readApiError(res, "再翻訳ジョブ状態の取得に失敗しました"));
      }
      return (await res.json()).job;
    },
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status === "ready" || status === "failed" || query.state.status === "error") {
        return false;
      }
      return 1200;
    },
  });

  useEffect(() => {
    if (!trackedBlockJob) return;
    if (blockJobQuery.isError) {
      const targetId = trackedBlockJob.blockId;
      setBlockErrors((prev) => ({
        ...prev,
        [targetId]: (blockJobQuery.error as Error).message,
      }));
      setTrackedBlockJob(null);
      return;
    }
    const job = blockJobQuery.data;
    if (!job) return;
    if (job.status === "ready") {
      setTrackedBlockJob(null);
      void queryClient.invalidateQueries({ queryKey: ["paper-document", paperId] });
      void queryClient.invalidateQueries({ queryKey: ["paper-meta", paperId] });
    } else if (job.status === "failed") {
      const targetId = trackedBlockJob.blockId;
      setBlockErrors((prev) => ({
        ...prev,
        [targetId]: job.errorMessage ?? "段落の再翻訳に失敗しました",
      }));
      setTrackedBlockJob(null);
    }
  }, [trackedBlockJob, blockJobQuery.data, blockJobQuery.isError, blockJobQuery.error, paperId, queryClient]);

  // Restore & persist scroll position per paper across reloads.
  useEffect(() => {
    if (!doc || scrollRestoredRef.current) return;
    scrollRestoredRef.current = true;
    try {
      const savedY = window.sessionStorage.getItem(`en_paper2jp_scroll_${paperId}`);
      if (savedY) {
        const y = Number(savedY);
        if (Number.isFinite(y) && y > 0) {
          window.requestAnimationFrame(() => window.scrollTo(0, y));
        }
      }
    } catch {
      // Ignore storage errors
    }
  }, [doc, paperId]);

  useEffect(() => {
    let timer: number | undefined;
    const onScroll = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        try {
          window.sessionStorage.setItem(`en_paper2jp_scroll_${paperId}`, String(window.scrollY));
        } catch {
          // Ignore storage errors
        }
      }, 200);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (timer) window.clearTimeout(timer);
    };
  }, [paperId]);

  // Partial PATCH annotation mutation prevents highlight clicks & note saves from clobbering each other.
  const patchAnnotationMutation = useMutation({
    mutationFn: async (input: {
      blockId: string;
      color?: HighlightColor;
      noteMd?: string;
    }) => {
      const res = await api.api.papers[":id"].annotations[":blockId"].$patch({
        param: { id: paperId, blockId: input.blockId },
        json: {
          ...(input.color !== undefined ? { color: input.color } : {}),
          ...(input.noteMd !== undefined ? { noteMd: input.noteMd } : {}),
        },
      });
      if (!res.ok) throw new Error(await readApiError(res, "メモ・ハイライトの保存に失敗しました"));
      return { blockId: input.blockId, data: await res.json() };
    },
    onSuccess: ({ blockId, data }) => {
      queryClient.setQueryData<BlockAnnotation[]>(["paper-annotations", paperId], (prev) => {
        const list = prev ? prev.filter((a) => a.blockId !== blockId) : [];
        if (data.annotation) list.push(data.annotation);
        return list;
      });
      setBlockErrors((prev) => {
        const next = { ...prev };
        delete next[blockId];
        return next;
      });
    },
    onError: (err, vars) => {
      setBlockErrors((prev) => ({
        ...prev,
        [vars.blockId]: err instanceof Error ? err.message : "保存に失敗しました",
      }));
    },
  });

  const retranslatePaperMutation = useMutation({
    mutationFn: async (input: {
      translationStyle: TranslationStyle;
      glossaryId: string | null;
      forceReparse?: boolean;
    }) => {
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
      queryClient.removeQueries({ queryKey: ["paper-document", paperId] });
      void queryClient.invalidateQueries({ queryKey: ["paper-meta", paperId] });
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      void queryClient.invalidateQueries({ queryKey: ["papers-monitor"] });
      onBack();
    },
    onError: (err) => {
      setRetranslateError(err instanceof Error ? err.message : "再翻訳の開始に失敗しました");
    },
  });

  const retryFailedPaperMutation = useMutation({
    mutationFn: async () => {
      const res = await api.api.papers[":id"].retranslate.$post({
        param: { id: paperId },
        json: {},
      });
      if (!res.ok) throw new Error(await readApiError(res, "再試行の開始に失敗しました"));
      return res.json();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["paper-meta", paperId] });
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      void queryClient.invalidateQueries({ queryKey: ["papers-monitor"] });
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
      setRetransBlockId((curr) => (curr === blockId ? null : curr));
      setRetransContext("");
      setBlockErrors((prev) => {
        const next = { ...prev };
        delete next[blockId];
        return next;
      });
      setTrackedBlockJob({ jobId: data.jobId, blockId });
    },
    onError: (err, vars) => {
      setBlockErrors((prev) => ({
        ...prev,
        [vars.blockId]: err instanceof Error ? err.message : "再翻訳の開始に失敗しました",
      }));
    },
  });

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

  const anyJobActive = Boolean(trackedBlockJob) || isPartial;
  const annotationsReady = !annotationsQuery.isLoading && !annotationsQuery.isError;

  function openAssetById(assetId: string) {
    const found = assetMap.get(assetId);
    if (found) setModalAsset(found);
  }

  function handleColorPick(blockId: string, color: HighlightColor) {
    if (!annotationsReady) return;
    const existing = annotationMap.get(blockId);
    const nextColor = existing?.color === color ? "none" : color;
    patchAnnotationMutation.mutate({ blockId, color: nextColor });
  }

  function openNoteEditor(blockId: string) {
    if (!annotationsReady) return;
    const existing = annotationMap.get(blockId);
    setEditingNoteBlockId(blockId);
    setNoteDraft(existing?.noteMd ?? "");
    setRetransBlockId(null);
  }

  function saveNote(blockId: string) {
    patchAnnotationMutation.mutate(
      { blockId, noteMd: noteDraft },
      {
        onSuccess: () => {
          setEditingNoteBlockId((curr) => (curr === blockId ? null : curr));
        },
      },
    );
  }

  async function handleExportHtml() {
    setExportError(null);
    setExporting(true);
    try {
      await downloadExportHtml(paperId, {
        includeNotes: includeNotesOnExport,
        fallbackTitle: paperMeta?.title || doc?.metadata.title_en,
      });
    } catch (err) {
      setExportError(err instanceof Error ? err.message : "HTML出力に失敗しました");
    } finally {
      setExporting(false);
    }
  }

  function renderBlockToolsAndNote(block: DocumentBlock, allowRetranslate: boolean) {
    const ann = annotationMap.get(block.id);
    const isTargetBlockRunning = trackedBlockJob?.blockId === block.id;
    const blockError = blockErrors[block.id];
    const isEditingNote = editingNoteBlockId === block.id;
    const isRetransOpen = retransBlockId === block.id;
    const canRetranslate = allowRetranslate && isOwner && !block.skip_translation && !isPartial;

    return (
      <>
        {showAnnotations && ann && ann.noteMd.trim() && !isEditingNote && (
          <aside className="block-note-card">
            <div className="block-note-head">
              <span className="block-note-label">研究メモ</span>
              <button
                type="button"
                className="block-tool-btn"
                disabled={!annotationsReady}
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
                  aria-pressed={isActive}
                  disabled={!annotationsReady}
                  onClick={() => handleColorPick(block.id, c.value)}
                />
              );
            })}
          </div>

          <button
            type="button"
            className="block-tool-btn"
            disabled={!annotationsReady}
            onClick={() => openNoteEditor(block.id)}
          >
            {ann?.noteMd.trim() ? "メモ編集" : "メモ"}
          </button>

          {canRetranslate && (
            <button
              type="button"
              className="block-tool-btn"
              disabled={anyJobActive}
              onClick={() => {
                setRetransBlockId(isRetransOpen ? null : block.id);
                setEditingNoteBlockId(null);
                setRetransContext("");
              }}
            >
              この段落を再翻訳
            </button>
          )}

          <button
            type="button"
            className="block-tool-btn"
            title={`元PDFの p.${block.page} を確認`}
            onClick={() => setPdfDrawerPage(block.page)}
          >
            p.{block.page}
          </button>

          {isTargetBlockRunning && (
            <span className="block-tool-status">
              {blockJobQuery.data?.stageMessage || "再翻訳中..."}
            </span>
          )}
        </div>

        {blockError && <div className="block-tool-error">{blockError}</div>}

        {isEditingNote && (
          <div className="block-note-editor">
            <textarea
              className="textarea"
              rows={3}
              maxLength={10000}
              aria-label="研究メモ"
              placeholder="Markdownメモを入力（例: - 重要ポイント / **強調** / `用語`）"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setEditingNoteBlockId(null);
                } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  saveNote(block.id);
                }
              }}
            />
            <div className="block-editor-actions">
              <span style={{ marginRight: "auto", fontSize: "0.72rem", color: "var(--ink-faint)" }}>
                {noteDraft.length} / 10000 · Ctrl+Enter 保存
              </span>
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
                disabled={patchAnnotationMutation.isPending}
                onClick={() => saveNote(block.id)}
              >
                {patchAnnotationMutation.isPending ? "保存中..." : "メモを保存"}
              </button>
            </div>
          </div>
        )}

        {isRetransOpen && (
          <form
            className="block-retranslate-bar"
            onSubmit={(e) => {
              e.preventDefault();
              retranslateBlockMutation.mutate({
                blockId: block.id,
                customContext: retransContext,
              });
            }}
          >
            <input
              className="input"
              type="text"
              maxLength={1000}
              aria-label="追加指示・コンテキスト"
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
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={retranslateBlockMutation.isPending || anyJobActive}
              >
                {retranslateBlockMutation.isPending ? "送信中..." : "再翻訳を実行"}
              </button>
            </div>
          </form>
        )}
      </>
    );
  }

  function renderJaContent(block: DocumentBlock) {
    if (block.target_ja) {
      return <MathText text={block.target_ja} />;
    }
    if (isPartial && !block.skip_translation) {
      return <span className="pending-ja">翻訳中...</span>;
    }
    return <MathText text={block.source_en} />;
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
      trackedBlockJob?.blockId === block.id;

    if (block.kind === "heading") {
      const HeadingTag =
        block.level && block.level >= 3 ? "h4" : block.level === 2 ? "h3" : "h2";
      return (
        <section
          className={`reader-block reader-block-heading ${pinned ? "tools-pinned" : ""}`}
          id={block.id}
          data-highlight={hlAttr}
        >
          <div className={`pair-grid ${layout === "interleaved" ? "interleaved" : ""} ${langMode !== "both" ? "single" : ""}`}>
            {langMode !== "ja" && (
              <div className="col-en">
                <HeadingTag>
                  <MathText text={block.source_en} />
                </HeadingTag>
              </div>
            )}
            {langMode !== "en" && (
              <div className="col-ja">
                <HeadingTag>{renderJaContent(block)}</HeadingTag>
              </div>
            )}
          </div>
          {renderBlockToolsAndNote(block, !block.skip_translation)}
        </section>
      );
    }

    if (block.kind === "formula") {
      return (
        <div
          className={`reader-block block-formula-card ${pinned ? "tools-pinned" : ""}`}
          id={block.id}
          data-highlight={hlAttr}
        >
          <FormulaBlock latex={block.latex ?? block.source_en} />
          {renderBlockToolsAndNote(block, false)}
        </div>
      );
    }

    if (block.kind === "code") {
      return (
        <div
          className={`reader-block block-code-card ${pinned ? "tools-pinned" : ""}`}
          id={block.id}
          data-highlight={hlAttr}
        >
          <pre>
            <code>{block.source_en}</code>
          </pre>
          {renderBlockToolsAndNote(block, false)}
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
                {renderJaContent(block)}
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
        {!block.skip_translation && renderBlockToolsAndNote(block, true)}
      </div>
    );
  }

  if (paperMetaQuery.isLoading) {
    return (
      <div className="reader-shell">
        <div className="workspace-container">
          <div className="empty-state">論文情報を読み込み中...</div>
        </div>
      </div>
    );
  }

  if (paperMetaQuery.isError) {
    return (
      <div className="reader-shell">
        <div className="workspace-container">
          <button type="button" className="btn btn-sm" onClick={onBack} style={{ marginBottom: "1rem" }}>
            ← ライブラリに戻る
          </button>
          <div className="error-banner">
            {(paperMetaQuery.error as Error | null)?.message ?? "論文情報を読み込めませんでした。"}
          </div>
        </div>
      </div>
    );
  }

  if (paperMeta && !isDocReadable) {
    const job = paperMeta.latestJob;
    const isParsing = paperMeta.status === "parsing";
    const isIndeterminate =
      paperMeta.status === "queued" || (isParsing && (!job || job.progressTotal <= 1));
    const pct =
      job && job.progressTotal > 0
        ? Math.min(100, Math.round((job.progressCurrent / job.progressTotal) * 100))
        : 0;

    return (
      <div className="reader-shell">
        <div className="workspace-container">
          <button type="button" className="btn btn-sm" onClick={onBack} style={{ marginBottom: "1rem" }}>
            ← ライブラリに戻る
          </button>
          <h1 style={{ margin: "0 0 0.75rem", fontSize: "1.35rem" }}>{paperMeta.title}</h1>
          {paperMeta.status === "failed" ? (
            <>
              <div className="error-banner" style={{ marginBottom: "1rem" }}>
                {paperMeta.errorMessage || "処理中にエラーが発生しました。再試行してください。"}
              </div>
              {retryFailedPaperMutation.isError && (
                <div className="error-banner" style={{ marginBottom: "1rem" }}>
                  {(retryFailedPaperMutation.error as Error).message}
                </div>
              )}
              {paperMeta.isOwner && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={retryFailedPaperMutation.isPending}
                  onClick={() => retryFailedPaperMutation.mutate()}
                >
                  {retryFailedPaperMutation.isPending ? "再試行を送信中..." : "再試行"}
                </button>
              )}
            </>
          ) : (
            <div className="empty-state" style={{ textAlign: "left" }}>
              <div className="progress-wrap" style={{ marginTop: 0 }}>
                <div className="progress-track">
                  <div
                    className={`progress-fill ${isIndeterminate ? "indeterminate" : ""}`}
                    style={{ width: isIndeterminate ? undefined : `${pct}%` }}
                  />
                </div>
                <div className="progress-caption">
                  <span>{job?.stageMessage || "翻訳を準備中..."}</span>
                  <span>
                    {isIndeterminate
                      ? isParsing
                        ? "構造解析中..."
                        : job?.queuePosition
                          ? `待機中（${job.queuePosition}番目）`
                          : "待機中"
                      : `${job?.progressCurrent ?? 0} / ${job?.progressTotal ?? 0} (${pct}%)`}
                  </span>
                </div>
              </div>
              <p style={{ margin: "0.75rem 0 0", fontSize: "0.88rem", color: "var(--ink-muted)" }}>
                要旨の翻訳が完了すると自動的にリーダーが開きます。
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
  const pdfBaseUrl = `/api/papers/${encodeURIComponent(paperId)}/pdf`;
  const maxPdfPage = Math.max(1, doc.metadata.page_count || 1);

  return (
    <div className={`reader-shell ${pdfDrawerPage !== null ? "pdf-drawer-open" : ""}`}>
      <header className="reader-toolbar">
        <div className="reader-toolbar-inner">
          <div className="reader-toolbar-left">
            <button type="button" className="btn btn-sm" onClick={onBack}>
              ← 一覧
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-pressed={showToc}
              onClick={() => updatePref("showToc", !showToc)}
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
                aria-pressed={layout === "side-by-side"}
                onClick={() => updatePref("layout", "side-by-side")}
              >
                左右並列
              </button>
              <button
                type="button"
                className={layout === "interleaved" ? "active" : ""}
                aria-pressed={layout === "interleaved"}
                onClick={() => updatePref("layout", "interleaved")}
              >
                上下交互
              </button>
            </div>

            <div className="seg-group" role="group" aria-label="言語切替">
              <button
                type="button"
                className={langMode === "both" ? "active" : ""}
                aria-pressed={langMode === "both"}
                onClick={() => updatePref("langMode", "both")}
              >
                日英対訳
              </button>
              <button
                type="button"
                className={langMode === "en" ? "active" : ""}
                aria-pressed={langMode === "en"}
                onClick={() => updatePref("langMode", "en")}
              >
                英語
              </button>
              <button
                type="button"
                className={langMode === "ja" ? "active" : ""}
                aria-pressed={langMode === "ja"}
                onClick={() => updatePref("langMode", "ja")}
              >
                日本語
              </button>
            </div>

            <div className="seg-group" role="group" aria-label="図表配置">
              <button
                type="button"
                className={figureMode === "anchored" ? "active" : ""}
                aria-pressed={figureMode === "anchored"}
                onClick={() => updatePref("figureMode", "anchored")}
              >
                言及箇所付近
              </button>
              <button
                type="button"
                className={figureMode === "original" ? "active" : ""}
                aria-pressed={figureMode === "original"}
                onClick={() => updatePref("figureMode", "original")}
              >
                元の出現順
              </button>
            </div>

            <button
              type="button"
              className={`toggle-pill ${showAnnotations ? "active" : ""}`}
              aria-pressed={showAnnotations}
              onClick={() => updatePref("showAnnotations", !showAnnotations)}
            >
              メモ表示
            </button>

            <button
              type="button"
              className={`toggle-pill ${pdfDrawerPage !== null ? "active" : ""}`}
              aria-pressed={pdfDrawerPage !== null}
              onClick={() => setPdfDrawerPage((curr) => (curr === null ? 1 : null))}
            >
              元PDF
            </button>

            {!isPartial && (
              <div className="reader-export-inline">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={exporting}
                  onClick={() => {
                    void handleExportHtml();
                  }}
                >
                  {exporting ? "出力中..." : "HTML出力"}
                </button>
                <label className="export-notes-check">
                  <input
                    type="checkbox"
                    checked={includeNotesOnExport}
                    onChange={(e) => updatePref("includeNotesOnExport", e.target.checked)}
                  />
                  メモ含む
                </label>
              </div>
            )}

            {isOwner && !isPartial && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={anyJobActive}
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
                  <MathText
                    text={langMode === "en" ? sec.title_en : sec.title_ja || sec.title_en}
                  />
                </a>
              ))
            )}
          </aside>
        )}

        <main className="reader-main">
          {isPartial && (
            <div className="progressive-banner" role="status" aria-live="polite">
              要旨・導入から先行閲覧中です。残りのセクション・図表をバックグラウンドで並列翻訳中（自動更新）...
            </div>
          )}

          {annotationsQuery.isError && (
            <div className="error-banner" style={{ marginBottom: "1rem" }}>
              注釈の読み込みに失敗したため、既存メモ保護のため編集を一時無効化しています。
            </div>
          )}

          {exportError && (
            <div className="error-banner" style={{ marginBottom: "1rem" }}>
              {exportError}
            </div>
          )}

          <header className="reader-hero">
            <div className="reader-meta-line">
              <span>{doc.metadata.page_count} pages</span>
              <span>Parser: {doc.metadata.parser_backend}</span>
              <span>Translator: {doc.metadata.translation_model}</span>
              <span>
                {doc.metadata.translation_style === "plain" ? "だ・である調" : "です・ます調"}
              </span>
            </div>
            <h1>
              <MathText text={doc.metadata.title_en} />
            </h1>
            {doc.metadata.title_ja && (
              <p className="reader-hero-ja">
                <MathText text={doc.metadata.title_ja} />
              </p>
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
                      {doc.metadata.abstract_ja ? (
                        <MathText text={doc.metadata.abstract_ja} />
                      ) : isPartial ? (
                        <span className="pending-ja">翻訳中...</span>
                      ) : (
                        <MathText text={doc.metadata.abstract_en} />
                      )}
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
                  figureMode === "anchored" && asset.first_mention_block_id === block.id
                    ? "言及箇所の直下に配置"
                    : "元の出現順";
                return (
                  <FigureCard
                    key={asset.id}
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

      {pdfDrawerPage !== null && (
        <aside className="pdf-drawer-shell" aria-label="原文PDFプレビュー">
          <div className="pdf-drawer-header">
            <span className="pdf-drawer-title">
              原文PDF · p.{pdfDrawerPage} / {maxPdfPage}
            </span>
            <div className="pdf-drawer-actions">
              <button
                type="button"
                className="btn btn-sm"
                aria-label="前のページ"
                disabled={pdfDrawerPage <= 1}
                onClick={() => setPdfDrawerPage((p) => (p === null ? 1 : Math.max(1, p - 1)))}
              >
                &lt;
              </button>
              <button
                type="button"
                className="btn btn-sm"
                aria-label="次のページ"
                disabled={pdfDrawerPage >= maxPdfPage}
                onClick={() =>
                  setPdfDrawerPage((p) => (p === null ? 1 : Math.min(maxPdfPage, p + 1)))
                }
              >
                &gt;
              </button>
              <a
                className="btn btn-sm"
                href={`${pdfBaseUrl}#page=${pdfDrawerPage}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                別タブで開く
              </a>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPdfDrawerPage(null)}
              >
                閉じる
              </button>
            </div>
          </div>
          <iframe
            key={pdfDrawerPage}
            src={`${pdfBaseUrl}#page=${pdfDrawerPage}`}
            title="原文PDF"
            className="pdf-drawer-iframe"
          />
        </aside>
      )}

      <FigureModal
        paperId={paperId}
        asset={modalAsset}
        langMode={langMode}
        onClose={() => setModalAsset(null)}
      />

      {retranslateOpen && paperMeta && (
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
