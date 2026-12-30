import { useState, type ChangeEvent, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GlossaryDomain, Visibility } from "@en-paper2jp/schema";
import { api, downloadGlossaryFile, readApiError } from "../api/client";

interface GlossaryViewProps {
  selectedId: string | null;
  onSelectGlossary: (id: string | null) => void;
}

const DOMAIN_LABEL: Record<GlossaryDomain, string> = {
  general: "一般",
  stem: "理工系",
  medical: "医療系",
};

export function GlossaryView({ selectedId, onSelectGlossary }: GlossaryViewProps) {
  const queryClient = useQueryClient();
  const [newName, setNewName] = useState("");
  const [newDomain, setNewDomain] = useState<GlossaryDomain>("stem");
  const [sourceTerm, setSourceTerm] = useState("");
  const [targetTerm, setTargetTerm] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importSummary, setImportSummary] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: ["glossaries"],
    queryFn: async () => {
      const res = await api.api.glossaries.$get();
      if (!res.ok) throw new Error(await readApiError(res, "用語集の取得に失敗しました"));
      return (await res.json()).glossaries;
    },
  });

  const activeId = selectedId ?? listQuery.data?.[0]?.id ?? null;

  const detailQuery = useQuery({
    queryKey: ["glossary", activeId],
    enabled: Boolean(activeId),
    queryFn: async () => {
      const res = await api.api.glossaries[":id"].$get({
        param: { id: activeId! },
      });
      if (!res.ok) throw new Error(await readApiError(res, "詳細の取得に失敗しました"));
      return (await res.json()).glossary;
    },
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await api.api.glossaries.$post({
        json: { name: newName.trim(), domain: newDomain, description: "" },
      });
      if (!res.ok) throw new Error(await readApiError(res, "作成に失敗しました"));
      return (await res.json()).glossary;
    },
    onSuccess: (created) => {
      setNewName("");
      onSelectGlossary(created.id);
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ["glossaries"] });
    },
    onError: (err) => setError((err as Error).message),
  });

  const presetMutation = useMutation({
    mutationFn: async (preset: "stem_ai" | "medical_clinical") => {
      const res = await api.api.glossaries.presets.$post({ json: { preset } });
      if (!res.ok) throw new Error(await readApiError(res, "テンプレート作成に失敗しました"));
      return (await res.json()).glossary;
    },
    onSuccess: (created) => {
      onSelectGlossary(created.id);
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ["glossaries"] });
    },
    onError: (err) => setError((err as Error).message),
  });

  const toggleVisibilityMutation = useMutation({
    mutationFn: async (input: { id: string; visibility: Visibility }) => {
      const res = await api.api.glossaries[":id"].$patch({
        param: { id: input.id },
        json: { visibility: input.visibility },
      });
      if (!res.ok) throw new Error(await readApiError(res, "公開範囲の更新に失敗しました"));
      return input.id;
    },
    onSuccess: (glossaryId) => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ["glossary", glossaryId] });
      void queryClient.invalidateQueries({ queryKey: ["glossaries"] });
    },
    onError: (err) => setError((err as Error).message),
  });

  const addEntryMutation = useMutation({
    mutationFn: async (glossaryId: string) => {
      const res = await api.api.glossaries[":id"].entries.$post({
        param: { id: glossaryId },
        json: {
          sourceTerm: sourceTerm.trim(),
          targetTerm: targetTerm.trim(),
          note: note.trim(),
        },
      });
      if (!res.ok) throw new Error(await readApiError(res, "用語の追加に失敗しました"));
      return glossaryId;
    },
    onSuccess: (glossaryId) => {
      setSourceTerm("");
      setTargetTerm("");
      setNote("");
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ["glossary", glossaryId] });
      void queryClient.invalidateQueries({ queryKey: ["glossaries"] });
    },
    onError: (err) => setError((err as Error).message),
  });

  const importMutation = useMutation({
    mutationFn: async (glossaryId: string) => {
      const res = await api.api.glossaries[":id"].import.$post({
        param: { id: glossaryId },
        json: { content: importText, format: "auto" },
      });
      if (!res.ok) throw new Error(await readApiError(res, "インポートに失敗しました"));
      return { glossaryId, data: await res.json() };
    },
    onSuccess: ({ glossaryId, data }) => {
      setError(null);
      setImportSummary(
        `新規 ${data.imported} 件 / 更新 ${data.updated} 件 / スキップ ${data.skipped.length} 件（合計 ${data.totalEntries} 件）`,
      );
      setImportText("");
      void queryClient.invalidateQueries({ queryKey: ["glossary", glossaryId] });
      void queryClient.invalidateQueries({ queryKey: ["glossaries"] });
    },
    onError: (err) => {
      setImportSummary(null);
      setError((err as Error).message);
    },
  });

  const deleteEntryMutation = useMutation({
    mutationFn: async (input: { glossaryId: string; entryId: string }) => {
      const res = await api.api.glossaries[":id"].entries[":entryId"].$delete({
        param: { id: input.glossaryId, entryId: input.entryId },
      });
      if (!res.ok) throw new Error(await readApiError(res, "削除に失敗しました"));
      return input.glossaryId;
    },
    onSuccess: (glossaryId) => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ["glossary", glossaryId] });
      void queryClient.invalidateQueries({ queryKey: ["glossaries"] });
    },
    onError: (err) => setError((err as Error).message),
  });

  const deleteGlossaryMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await api.api.glossaries[":id"].$delete({ param: { id } });
      if (!res.ok) throw new Error(await readApiError(res, "用語集の削除に失敗しました"));
      return id;
    },
    onSuccess: () => {
      setError(null);
      onSelectGlossary(null);
      void queryClient.invalidateQueries({ queryKey: ["glossaries"] });
    },
    onError: (err) => setError((err as Error).message),
  });

  function handleCreateGlossary(ev: FormEvent) {
    ev.preventDefault();
    if (!newName.trim()) return;
    createMutation.mutate();
  }

  function handleAddEntry(ev: FormEvent) {
    ev.preventDefault();
    if (!activeId || !sourceTerm.trim() || !targetTerm.trim()) return;
    addEntryMutation.mutate(activeId);
  }

  async function handleExport(format: "csv" | "tsv") {
    if (!activeId) return;
    try {
      setError(null);
      await downloadGlossaryFile(activeId, format);
    } catch (err) {
      setError(err instanceof Error ? err.message : "エクスポートに失敗しました");
    }
  }

  async function handleImportFile(ev: ChangeEvent<HTMLInputElement>) {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      setImportText(text);
      setImportSummary(null);
      setError(null);
    } catch {
      setError("ファイルの読み込みに失敗しました");
    }
  }

  const glossaries = listQuery.data ?? [];
  const activeDetail = detailQuery.data;

  return (
    <main className="workspace-container">
      <div className="page-header">
        <div>
          <h1>専門用語集（Glossary）</h1>
          <p className="page-subtitle">
            登録した対訳ペアは PLaMo 3 Translate の glossary 機能で訳語統一に適用されます。
          </p>
        </div>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => presetMutation.mutate("stem_ai")}
            disabled={presetMutation.isPending}
          >
            ＋ 理工系・AI スターター
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => presetMutation.mutate("medical_clinical")}
            disabled={presetMutation.isPending}
          >
            ＋ 医療・臨床研究スターター
          </button>
        </div>
      </div>

      {(error || listQuery.isError) && (
        <div className="error-banner" style={{ marginBottom: "1rem" }}>
          {error || (listQuery.error as Error).message}
        </div>
      )}

      <div className="glossary-layout">
        <aside className="glossary-sidebar">
          <form onSubmit={handleCreateGlossary} style={{ display: "grid", gap: "0.5rem" }}>
            <input
              className="input"
              aria-label="新しい用語集名"
              placeholder="新しい用語集名"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <div style={{ display: "flex", gap: "0.45rem" }}>
              <select
                className="select"
                aria-label="分野"
                value={newDomain}
                onChange={(e) => setNewDomain(e.target.value as GlossaryDomain)}
              >
                <option value="stem">理工系</option>
                <option value="medical">医療系</option>
                <option value="general">一般</option>
              </select>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={!newName.trim() || createMutation.isPending}
              >
                作成
              </button>
            </div>
          </form>

          <hr style={{ border: 0, borderTop: "1px solid var(--border-subtle)", margin: "0.15rem 0" }} />

          {glossaries.length === 0 ? (
            <p className="page-subtitle" style={{ margin: 0 }}>
              用語集がありません。上のスターターボタンから即座に追加できます。
            </p>
          ) : (
            <div style={{ display: "grid", gap: "0.25rem" }}>
              {glossaries.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className={`glossary-item ${g.id === activeId ? "active" : ""}`}
                  aria-current={g.id === activeId ? "true" : undefined}
                  onClick={() => {
                    if (g.id !== activeId) {
                      setImportOpen(false);
                      setImportSummary(null);
                      setImportText("");
                    }
                    onSelectGlossary(g.id);
                  }}
                >
                  <strong>{g.name}</strong>
                  <span>
                    {DOMAIN_LABEL[g.domain]} · {g.entryCount} 語
                    {g.visibility === "lab" ? ` · 共有(${g.ownerName})` : ""}
                  </span>
                </button>
              ))}
            </div>
          )}
        </aside>

        <section className="glossary-detail">
          {activeId && detailQuery.isLoading ? (
            <div className="empty-state" style={{ border: 0, padding: "2.5rem 1rem" }}>
              用語集の詳細を読み込み中...
            </div>
          ) : activeId && detailQuery.isError ? (
            <div className="error-banner">
              {(detailQuery.error as Error).message}
            </div>
          ) : !activeDetail ? (
            <div className="empty-state" style={{ border: 0, padding: "2.5rem 1rem" }}>
              <h3>用語集を選択してください</h3>
              <p>左の一覧から選択するか、新規用語集を作成できます。</p>
            </div>
          ) : (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "1rem", flexWrap: "wrap" }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                    <h2 style={{ margin: 0, fontSize: "1.2rem" }}>{activeDetail.name}</h2>
                    {activeDetail.visibility === "lab" && (
                      <span className="visibility-badge lab">
                        研究室共有 · {activeDetail.ownerName}
                      </span>
                    )}
                  </div>
                  <p className="page-subtitle" style={{ marginTop: "0.25rem" }}>
                    {DOMAIN_LABEL[activeDetail.domain]} · {activeDetail.entryCount} 語登録
                    {activeDetail.description ? ` — ${activeDetail.description}` : ""}
                  </p>
                </div>
                <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void handleExport("csv");
                    }}
                  >
                    CSV出力
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void handleExport("tsv");
                    }}
                  >
                    TSV出力
                  </button>
                  {activeDetail.isOwner && (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setImportOpen((curr) => !curr);
                          setImportSummary(null);
                        }}
                      >
                        CSV/TSVインポート
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={toggleVisibilityMutation.isPending}
                        onClick={() =>
                          toggleVisibilityMutation.mutate({
                            id: activeDetail.id,
                            visibility: activeDetail.visibility === "lab" ? "private" : "lab",
                          })
                        }
                      >
                        {activeDetail.visibility === "lab" ? "非公開にする" : "研究室に共有"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => {
                          if (window.confirm(`「${activeDetail.name}」を削除しますか？`)) {
                            deleteGlossaryMutation.mutate(activeDetail.id);
                          }
                        }}
                      >
                        用語集を削除
                      </button>
                    </>
                  )}
                </div>
              </div>

              {importSummary && (
                <div className="success-banner" role="status" style={{ marginTop: "0.65rem" }}>
                  {importSummary}
                </div>
              )}

              {activeDetail.isOwner && importOpen && (
                <div className="glossary-import-panel">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: "0.84rem" }}>
                      CSV / TSV 一括インポート（source, target, note 列・重複時は上書き更新）
                    </strong>
                    <label className="btn btn-sm" style={{ cursor: "pointer" }}>
                      ファイル選択
                      <input
                        type="file"
                        accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
                        style={{ display: "none" }}
                        onChange={(e) => {
                          void handleImportFile(e);
                        }}
                      />
                    </label>
                  </div>
                  <textarea
                    className="textarea"
                    rows={5}
                    aria-label="CSVまたはTSVテキスト"
                    placeholder={"source,target,note\nablation study,アブレーション実験,要素除去\nlatency,レイテンシ,"}
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.45rem" }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setImportOpen(false)}
                    >
                      閉じる
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!importText.trim() || importMutation.isPending}
                      onClick={() => importMutation.mutate(activeDetail.id)}
                    >
                      {importMutation.isPending ? "インポート中..." : "インポート実行"}
                    </button>
                  </div>
                </div>
              )}

              {activeDetail.isOwner ? (
                <form className="entry-form" onSubmit={handleAddEntry}>
                  <input
                    className="input"
                    aria-label="英語の原語"
                    placeholder="英語の原語（例: ablation study）"
                    value={sourceTerm}
                    onChange={(e) => setSourceTerm(e.target.value)}
                    required
                  />
                  <input
                    className="input"
                    aria-label="日本語の訳語"
                    placeholder="日本語の訳語（例: アブレーション実験）"
                    value={targetTerm}
                    onChange={(e) => setTargetTerm(e.target.value)}
                    required
                  />
                  <input
                    className="input"
                    aria-label="メモ"
                    placeholder="メモ（任意）"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={addEntryMutation.isPending}
                  >
                    追加
                  </button>
                </form>
              ) : (
                <div className="readonly-notice">
                  研究室共有（閲覧・翻訳適用のみ）— 作成者: {activeDetail.ownerName}
                </div>
              )}

              {activeDetail.entries.length === 0 ? (
                <p className="page-subtitle" style={{ marginTop: "1rem" }}>
                  まだ用語が登録されていません。
                </p>
              ) : (
                <table className="entry-table" style={{ marginTop: activeDetail.isOwner ? 0 : "1rem" }}>
                  <thead>
                    <tr>
                      <th scope="col">原語（EN）</th>
                      <th scope="col">指定訳語（JA）</th>
                      <th scope="col">メモ</th>
                      {activeDetail.isOwner && <th scope="col" style={{ width: "80px" }}></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {activeDetail.entries.map((entry) => (
                      <tr key={entry.id}>
                        <td style={{ fontFamily: "var(--font-serif)" }}>{entry.sourceTerm}</td>
                        <td>{entry.targetTerm}</td>
                        <td style={{ color: "var(--ink-muted)" }}>{entry.note || "—"}</td>
                        {activeDetail.isOwner && (
                          <td style={{ textAlign: "right" }}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() =>
                                deleteEntryMutation.mutate({
                                  glossaryId: activeDetail.id,
                                  entryId: entry.id,
                                })
                              }
                            >
                              削除
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </section>
      </div>
    </main>
  );
}
