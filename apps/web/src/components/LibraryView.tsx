import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PaperSummary, Visibility } from "@en-paper2jp/schema";
import { api, readApiError } from "../api/client";
import { UploadModal } from "./UploadModal";

interface LibraryViewProps {
  onOpenPaper: (paperId: string) => void;
}

const STATUS_LABEL: Record<PaperSummary["status"], string> = {
  queued: "待機中",
  parsing: "PDF解析中",
  translating: "翻訳中",
  ready: "完了",
  failed: "失敗",
};

type ScopeTab = "mine" | "lab" | "all";

export function LibraryView({ onOpenPaper }: LibraryViewProps) {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<ScopeTab>("mine");
  const [search, setSearch] = useState("");
  const [selectedTag, setSelectedTag] = useState("");
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);

  const papersQuery = useQuery({
    queryKey: ["papers", scope, search, selectedTag, favoriteOnly],
    queryFn: async () => {
      const res = await api.api.papers.$get({
        query: {
          scope,
          q: search.trim() || undefined,
          tag: selectedTag || undefined,
          favorite: favoriteOnly ? "true" : undefined,
        },
      });
      if (!res.ok) throw new Error(await readApiError(res, "論文一覧の取得に失敗しました"));
      return (await res.json()).papers;
    },
    refetchInterval: (query) => {
      const list = query.state.data ?? [];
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

  const toggleFavoriteMutation = useMutation({
    mutationFn: async (paper: PaperSummary) => {
      const res = await api.api.papers[":id"].$patch({
        param: { id: paper.id },
        json: { isFavorite: !paper.isFavorite },
      });
      if (!res.ok) throw new Error(await readApiError(res, "更新に失敗しました"));
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
    },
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
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      void queryClient.invalidateQueries({ queryKey: ["paper-meta"] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (paperId: string) => {
      const res = await api.api.papers[":id"].$delete({
        param: { id: paperId },
      });
      if (!res.ok) throw new Error(await readApiError(res, "削除に失敗しました"));
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
    },
  });

  const papers = papersQuery.data ?? [];
  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const p of papers) {
      for (const t of p.tags) set.add(t);
    }
    return Array.from(set).sort();
  }, [papers]);

  return (
    <main className="workspace-container">
      <div className="page-header">
        <div>
          <h1>論文ライブラリ</h1>
          <p className="page-subtitle">
            アップロードした英語論文はオンプレワーカーが順次解析・対訳化します。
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
          aria-selected={scope === "mine"}
          className={scope === "mine" ? "active" : ""}
          onClick={() => setScope("mine")}
        >
          自分の論文
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={scope === "lab"}
          className={scope === "lab" ? "active" : ""}
          onClick={() => setScope("lab")}
        >
          研究室共有
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={scope === "all"}
          className={scope === "all" ? "active" : ""}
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
            placeholder="タイトル・ファイル名・タグで検索..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <button
          type="button"
          className={`btn btn-sm ${favoriteOnly ? "btn-primary" : ""}`}
          onClick={() => setFavoriteOnly((v) => !v)}
        >
          {favoriteOnly ? "★ お気に入りのみ" : "☆ お気に入りで絞る"}
        </button>
      </div>

      {allTags.length > 0 && (
        <div className="tag-row">
          <button
            type="button"
            className={`tag-pill ${selectedTag === "" ? "active" : ""}`}
            onClick={() => setSelectedTag("")}
          >
            すべて
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={`tag-pill ${selectedTag === tag ? "active" : ""}`}
              onClick={() => setSelectedTag(selectedTag === tag ? "" : tag)}
            >
              #{tag}
            </button>
          ))}
        </div>
      )}

      {papersQuery.isError && (
        <div className="error-banner" style={{ marginBottom: "1rem" }}>
          {(papersQuery.error as Error).message}
        </div>
      )}

      {papersQuery.isLoading ? (
        <div className="empty-state">読み込み中...</div>
      ) : papers.length === 0 ? (
        <div className="empty-state">
          <h3>
            {scope === "lab" ? "研究室共有の論文はまだありません" : "論文がまだありません"}
          </h3>
          <p>
            {scope === "lab"
              ? "他のメンバーが論文を「研究室共有」に設定するとここに表示されます。"
              : "英語の論文PDFをアップロードして、言及箇所に図表を自動配置した日英対訳ビューを試してみましょう。"}
          </p>
          {scope !== "lab" && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setUploadOpen(true)}
            >
              最初のPDFをアップロード
            </button>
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
            const pct =
              job && job.progressTotal > 0
                ? Math.min(100, Math.round((job.progressCurrent / job.progressTotal) * 100))
                : paper.status === "parsing"
                  ? 12
                  : 4;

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
                      <div className="progress-fill" style={{ width: `${pct}%` }} />
                    </div>
                    <div className="progress-caption">
                      <span>{job.stageMessage}</span>
                      <span>
                        {job.progressTotal > 0
                          ? `${job.progressCurrent} / ${job.progressTotal} (${pct}%)`
                          : "準備中"}
                      </span>
                    </div>
                  </div>
                )}

                {paper.status === "failed" && paper.errorMessage && (
                  <div className="error-banner">{paper.errorMessage}</div>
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
                      <a
                        className="btn btn-sm"
                        href={`/api/papers/${paper.id}/export.html`}
                        download
                      >
                        オフラインHTML出力
                      </a>
                    </>
                  )}
                  {paper.isOwner && (
                    <>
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

      <UploadModal
        open={uploadOpen}
        glossaries={glossariesQuery.data ?? []}
        onClose={() => setUploadOpen(false)}
        onUploaded={() => {
          void queryClient.invalidateQueries({ queryKey: ["papers"] });
        }}
      />
    </main>
  );
}
