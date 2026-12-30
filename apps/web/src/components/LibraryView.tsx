import { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PaperSummary, Visibility } from "@en-paper2jp/schema";
import { api, downloadExportHtml, readApiError } from "../api/client";
import type { AppRoute, ScopeFilter } from "../lib/router";
import { EditPaperModal } from "./EditPaperModal";
import { UploadModal, type UploadBatchSummary } from "./UploadModal";

type LibraryRoute = Extract<AppRoute, { kind: "library" }>;

interface LibraryViewProps {
  route: LibraryRoute;
  onUpdateRoute: (next: LibraryRoute, replace?: boolean) => void;
  onOpenPaper: (paperId: string) => void;
  onNotify: (message: string, paperId?: string) => void;
}

const STATUS_LABEL: Record<PaperSummary["status"], string> = {
  queued: "待機中",
  parsing: "PDF解析中",
  translating: "翻訳中",
  ready: "完了",
  failed: "失敗",
};

function formatElapsed(startedAtIso: string | null, nowMs: number): string {
  if (!startedAtIso) return "";
  const elapsedSec = Math.max(0, Math.floor((nowMs - Date.parse(startedAtIso)) / 1000));
  const min = Math.floor(elapsedSec / 60);
  const sec = elapsedSec % 60;
  return min > 0 ? `${min}分${String(sec).padStart(2, "0")}秒` : `${sec}秒`;
}

export function LibraryView({
  route,
  onUpdateRoute,
  onOpenPaper,
  onNotify,
}: LibraryViewProps) {
  const queryClient = useQueryClient();
  const [searchInput, setSearchInput] = useState(route.q);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [editingPaper, setEditingPaper] = useState<PaperSummary | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [knownTags, setKnownTags] = useState<string[]>([]);

  const PAGE_SIZE = 20;
  const currentPage = Math.max(1, route.page ?? 1);

  useEffect(() => {
    setSearchInput(route.q);
  }, [route.q]);

  // Debounce search text into URL query param to prevent per-keystroke flicker.
  useEffect(() => {
    if (searchInput === route.q) return;
    const timer = window.setTimeout(() => {
      onUpdateRoute({ ...route, q: searchInput, page: 1 }, true);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput, route, onUpdateRoute]);

  const papersQuery = useQuery({
    queryKey: ["papers", route.scope, route.q, route.tag, route.fav, currentPage],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const res = await api.api.papers.$get({
        query: {
          scope: route.scope,
          q: route.q.trim() || undefined,
          tag: route.tag || undefined,
          favorite: route.scope !== "lab" && route.fav ? "true" : undefined,
          limit: String(PAGE_SIZE),
          offset: String((currentPage - 1) * PAGE_SIZE),
        },
      });
      if (!res.ok) throw new Error(await readApiError(res, "論文一覧の取得に失敗しました"));
      return await res.json();
    },
    refetchInterval: (query) => {
      const list = query.state.data?.papers ?? [];
      const hasActive = list.some(
        (p) => p.status === "queued" || p.status === "parsing" || p.status === "translating",
      );
      return hasActive ? 2000 : false;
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

  const papers = papersQuery.data?.papers ?? [];
  const totalPapers = papersQuery.data?.total ?? papers.length;
  const totalPages = Math.max(1, Math.ceil(totalPapers / PAGE_SIZE));
  const hasActiveJobs = papers.some(
    (p) => p.status === "queued" || p.status === "parsing" || p.status === "translating",
  );

  // Tick elapsed timer every second only while jobs are active.
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs]);

  // Accumulate seen tags so active tag filter never disappears when a search hits 0 results.
  useEffect(() => {
    if (papers.length === 0) return;
    setKnownTags((prev) => {
      const nextSet = new Set(prev);
      for (const p of papers) {
        for (const t of p.tags) nextSet.add(t);
      }
      if (nextSet.size === prev.length) return prev;
      return Array.from(nextSet).sort();
    });
  }, [papers]);

  const allTags = useMemo(() => {
    const set = new Set(knownTags);
    if (route.tag) set.add(route.tag);
    return Array.from(set).sort();
  }, [knownTags, route.tag]);

  const toggleFavoriteMutation = useMutation({
    mutationFn: async (paper: PaperSummary) => {
      const res = await api.api.papers[":id"].$patch({
        param: { id: paper.id },
        json: { isFavorite: !paper.isFavorite },
      });
      if (!res.ok) throw new Error(await readApiError(res, "お気に入りの更新に失敗しました"));
    },
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
    },
    onError: (err) => setActionError((err as Error).message),
  });

  const toggleVisibilityMutation = useMutation({
    mutationFn: async (input: { paperId: string; visibility: Visibility }) => {
      const res = await api.api.papers[":id"].$patch({
        param: { id: input.paperId },
        json: { visibility: input.visibility },
      });
      if (!res.ok) throw new Error(await readApiError(res, "公開範囲の更新に失敗しました"));
    },
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      void queryClient.invalidateQueries({ queryKey: ["paper-meta"] });
    },
    onError: (err) => setActionError((err as Error).message),
  });

  const retryMutation = useMutation({
    mutationFn: async (paperId: string) => {
      const res = await api.api.papers[":id"].retranslate.$post({
        param: { id: paperId },
        json: {},
      });
      if (!res.ok) throw new Error(await readApiError(res, "再試行の開始に失敗しました"));
    },
    onSuccess: () => {
      setActionError(null);
      onNotify("再翻訳キューに追加しました");
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      void queryClient.invalidateQueries({ queryKey: ["papers-monitor"] });
    },
    onError: (err) => setActionError((err as Error).message),
  });

  const deleteMutation = useMutation({
    mutationFn: async (paperId: string) => {
      const res = await api.api.papers[":id"].$delete({
        param: { id: paperId },
      });
      if (!res.ok) throw new Error(await readApiError(res, "削除に失敗しました"));
    },
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      void queryClient.invalidateQueries({ queryKey: ["papers-monitor"] });
    },
    onError: (err) => setActionError((err as Error).message),
  });

  const hasFilters = Boolean(route.q.trim() || route.tag || (route.scope !== "lab" && route.fav));

  function setScope(nextScope: ScopeFilter) {
    onUpdateRoute({
      ...route,
      scope: nextScope,
      fav: nextScope === "lab" ? false : route.fav,
      page: 1,
    });
  }

  return (
    <main className="workspace-container">
      <div className="page-header">
        <div>
          <h1>論文ライブラリ</h1>
          <p className="page-subtitle">
            アップロードした英語論文はオンプレワーカーが順次解析・対訳化します（要旨完了後に先読み可能）。
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setUploadOpen(true)}
        >
          ＋ PDFをアップロード
        </button>
      </div>

      <div className="scope-tabs" role="tablist" aria-label="表示範囲">
        <button
          type="button"
          role="tab"
          aria-selected={route.scope === "mine"}
          className={route.scope === "mine" ? "active" : ""}
          onClick={() => setScope("mine")}
        >
          自分の論文
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={route.scope === "lab"}
          className={route.scope === "lab" ? "active" : ""}
          onClick={() => setScope("lab")}
        >
          研究室共有
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={route.scope === "all"}
          className={route.scope === "all" ? "active" : ""}
          onClick={() => setScope("all")}
        >
          すべて
        </button>
      </div>

      <div className="filter-bar">
        <div className="search-input-wrap">
          <input
            className="input"
            type="search"
            aria-label="論文を検索"
            placeholder="タイトル・本文・要旨・メモ・タグで全文検索..."
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </div>
        {route.scope !== "lab" && (
          <button
            type="button"
            className={`btn btn-sm ${route.fav ? "btn-primary" : ""}`}
            aria-pressed={route.fav}
            onClick={() => onUpdateRoute({ ...route, fav: !route.fav, page: 1 })}
          >
            {route.fav ? "★ お気に入りのみ" : "☆ お気に入りで絞る"}
          </button>
        )}
        {hasFilters && (
          <span style={{ fontSize: "0.8rem", color: "var(--ink-muted)", whiteSpace: "nowrap" }}>
            {totalPapers} 件ヒット
          </span>
        )}
      </div>

      {allTags.length > 0 && (
        <div className="tag-row">
          <button
            type="button"
            className={`tag-pill ${route.tag === "" ? "active" : ""}`}
            aria-pressed={route.tag === ""}
            onClick={() => onUpdateRoute({ ...route, tag: "", page: 1 })}
          >
            すべて
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={`tag-pill ${route.tag === tag ? "active" : ""}`}
              aria-pressed={route.tag === tag}
              onClick={() => onUpdateRoute({ ...route, tag: route.tag === tag ? "" : tag, page: 1 })}
            >
              #{tag}
            </button>
          ))}
        </div>
      )}

      {(papersQuery.isError || actionError) && (
        <div className="error-banner" style={{ marginBottom: "1rem" }}>
          {actionError || (papersQuery.error as Error).message}
        </div>
      )}

      {papersQuery.isLoading ? (
        <div className="empty-state">読み込み中...</div>
      ) : papers.length === 0 ? (
        <div className="empty-state">
          <h3>
            {hasFilters
              ? "条件に一致する論文がありません"
              : route.scope === "lab"
                ? "研究室共有の論文はまだありません"
                : "論文がまだありません"}
          </h3>
          <p>
            {hasFilters
              ? "検索条件やタグフィルタを解除してもう一度お試しください。"
              : route.scope === "lab"
                ? "他のメンバーが論文を「研究室共有」に設定するとここに表示されます。"
                : "英語の論文PDFをアップロードして、言及箇所に図表を自動配置した日英対訳ビューを試してみましょう。"}
          </p>
          {hasFilters ? (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setSearchInput("");
                onUpdateRoute({ ...route, q: "", tag: "", fav: false });
              }}
            >
              フィルタを解除
            </button>
          ) : (
            route.scope !== "lab" && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setUploadOpen(true)}
              >
                最初のPDFをアップロード
              </button>
            )
          )}
        </div>
      ) : (
        <div className="paper-list">
          {papers.map((paper) => {
            const job = paper.latestJob;
            const isActive =
              paper.status === "queued" ||
              paper.status === "parsing" ||
              paper.status === "translating";
            const isParsing = paper.status === "parsing";
            const isIndeterminate =
              paper.status === "queued" || (isParsing && (!job || job.progressTotal <= 1));
            const pct =
              job && job.progressTotal > 0
                ? Math.min(100, Math.round((job.progressCurrent / job.progressTotal) * 100))
                : 0;
            const elapsed = formatElapsed(job?.startedAt ?? job?.createdAt ?? null, nowMs);
            const stalled =
              isActive &&
              job?.startedAt &&
              nowMs - Date.parse(job.startedAt) > 5 * 60 * 1000;

            return (
              <article key={paper.id} className="paper-card">
                <div className="paper-card-top">
                  <div style={{ minWidth: 0 }}>
                    <h2 className="paper-card-title">{paper.title}</h2>
                    <div className="paper-card-meta" style={{ marginTop: "0.3rem" }}>
                      <span className={`status-badge status-${paper.status}`}>
                        {STATUS_LABEL[paper.status]}
                      </span>
                      {(paper.visibility === "lab" || !paper.isOwner) && (
                        <span className="visibility-badge lab">
                          研究室共有 · {paper.ownerName}
                        </span>
                      )}
                      <span>{paper.originalFilename}</span>
                      {paper.pageCount > 0 && <span>{paper.pageCount}p</span>}
                      <span>
                        {paper.translationStyle === "plain" ? "だ・である調" : "です・ます調"}
                      </span>
                      {paper.glossaryName && <span>用語集: {paper.glossaryName}</span>}
                    </div>
                  </div>
                  {paper.isOwner && (
                    <button
                      type="button"
                      className={`fav-btn ${paper.isFavorite ? "active" : ""}`}
                      aria-label={paper.isFavorite ? "お気に入り解除" : "お気に入り登録"}
                      aria-pressed={paper.isFavorite}
                      onClick={() => toggleFavoriteMutation.mutate(paper)}
                    >
                      {paper.isFavorite ? "★" : "☆"}
                    </button>
                  )}
                </div>

                {paper.tags.length > 0 && (
                  <div className="paper-card-tags">
                    {paper.tags.map((t) => (
                      <span key={t} className="paper-tag">
                        #{t}
                      </span>
                    ))}
                  </div>
                )}

                {isActive && job && (
                  <div className="progress-wrap">
                    <div className="progress-track">
                      <div
                        className={`progress-fill ${isIndeterminate ? "indeterminate" : ""}`}
                        style={{ width: isIndeterminate ? undefined : `${pct}%` }}
                      />
                    </div>
                    <div className="progress-caption">
                      <span>
                        {job.stageMessage}
                        {elapsed ? ` · 経過 ${elapsed}` : ""}
                      </span>
                      <span>
                        {isIndeterminate
                          ? isParsing
                            ? "構造解析中..."
                            : job.queuePosition
                              ? `待機中（${job.queuePosition}番目）`
                              : "待機中"
                          : `${job.progressCurrent} / ${job.progressTotal} (${pct}%)`}
                      </span>
                    </div>
                  </div>
                )}

                {stalled && (
                  <div className="stall-warning">
                    処理に通常より時間がかかっています（ワーカーまたは vLLM サーバーの稼働状況を確認してください）。
                  </div>
                )}

                {paper.status === "failed" && (
                  <div className="error-banner">
                    {paper.errorMessage || "処理中にエラーが発生しました。再試行してください。"}
                  </div>
                )}

                <div className="paper-card-actions">
                  {paper.status === "ready" && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onOpenPaper(paper.id)}
                      >
                        リーダーで開く
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          void downloadExportHtml(paper.id, {
                            includeNotes: true,
                            fallbackTitle: paper.title,
                          }).catch((err: unknown) => {
                            setActionError(
                              err instanceof Error ? err.message : "HTML出力に失敗しました",
                            );
                          });
                        }}
                      >
                        オフラインHTML出力
                      </button>
                    </>
                  )}
                  {paper.status === "translating" && paper.partialReady && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onOpenPaper(paper.id)}
                    >
                      先読みで開く
                    </button>
                  )}
                  {paper.isOwner && paper.status === "failed" && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={retryMutation.isPending}
                      onClick={() => retryMutation.mutate(paper.id)}
                    >
                      再試行
                    </button>
                  )}
                  {paper.isOwner && (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setEditingPaper(paper)}
                      >
                        編集
                      </button>
                      {paper.status === "ready" && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={toggleVisibilityMutation.isPending}
                          onClick={() =>
                            toggleVisibilityMutation.mutate({
                              paperId: paper.id,
                              visibility: paper.visibility === "lab" ? "private" : "lab",
                            })
                          }
                        >
                          {paper.visibility === "lab" ? "非公開にする" : "研究室に共有"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        style={{ marginLeft: "auto" }}
                        onClick={() => {
                          if (window.confirm(`「${paper.title}」を削除しますか？`)) {
                            deleteMutation.mutate(paper.id);
                          }
                        }}
                      >
                        削除
                      </button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {totalPages > 1 && (
        <nav className="pagination-bar" aria-label="ページネーション">
          <button
            type="button"
            className="btn btn-sm"
            disabled={currentPage <= 1}
            onClick={() => onUpdateRoute({ ...route, page: Math.max(1, currentPage - 1) })}
          >
            ← 前へ
          </button>
          <span className="pagination-status">
            {currentPage} / {totalPages} ページ（全 {totalPapers} 件）
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={currentPage >= totalPages}
            onClick={() =>
              onUpdateRoute({ ...route, page: Math.min(totalPages, currentPage + 1) })
            }
          >
            次へ →
          </button>
        </nav>
      )}

      {uploadOpen && (
        <UploadModal
          open={uploadOpen}
          glossaries={glossariesQuery.data ?? []}
          onClose={() => setUploadOpen(false)}
          onUploaded={(summary: UploadBatchSummary) => {
            setSearchInput("");
            onUpdateRoute({ kind: "library", scope: "mine", q: "", tag: "", fav: false, page: 1 });
            void queryClient.invalidateQueries({ queryKey: ["papers"] });
            void queryClient.invalidateQueries({ queryKey: ["papers-monitor"] });
            if (summary.count === 1) {
              if (summary.instantCount === 1) {
                onNotify("同一PDFの既存訳を再利用しました（待ち時間0秒）", summary.firstPaperId);
              } else if (summary.reusedCount === 1) {
                onNotify("同一PDFの解析結果を再利用して翻訳キューへ追加しました");
              } else {
                onNotify("翻訳キューに追加しました。要旨完了後に先読みできます");
              }
            } else {
              const notes: string[] = [];
              if (summary.instantCount > 0) notes.push(`即時再利用 ${summary.instantCount}件`);
              if (summary.reusedCount > 0) notes.push(`解析再利用 ${summary.reusedCount}件`);
              const suffix = notes.length > 0 ? `（${notes.join(" / ")}）` : "";
              onNotify(`${summary.count} 件のPDFを追加しました${suffix}`);
            }
          }}
        />
      )}

      <EditPaperModal
        paper={editingPaper}
        onClose={() => setEditingPaper(null)}
        onSaved={(paperId) => {
          setActionError(null);
          onNotify("論文情報を更新しました");
          void queryClient.invalidateQueries({ queryKey: ["papers"] });
          void queryClient.invalidateQueries({ queryKey: ["paper-meta", paperId] });
          void queryClient.invalidateQueries({ queryKey: ["papers-monitor"] });
        }}
      />
    </main>
  );
}
