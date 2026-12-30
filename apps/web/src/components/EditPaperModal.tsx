import { useEffect, useState, type FormEvent } from "react";
import type { PaperSummary } from "@en-paper2jp/schema";
import { api, readApiError } from "../api/client";

interface EditPaperModalProps {
  paper: PaperSummary | null;
  onClose: () => void;
  onSaved: (paperId: string) => void;
}

export function EditPaperModal({ paper, onClose, onSaved }: EditPaperModalProps) {
  const [title, setTitle] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!paper) return;
    setTitle(paper.title);
    setTagsText(paper.tags.join(", "));
    setError(null);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [paper?.id]);

  useEffect(() => {
    if (!paper) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [paper, submitting, onClose]);

  if (!paper) return null;

  async function handleSubmit(ev: FormEvent) {
    ev.preventDefault();
    if (!paper) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("タイトルを入力してください。");
      return;
    }
    const tags = tagsText
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && t.length <= 40)
      .slice(0, 20);

    setError(null);
    setSubmitting(true);
    try {
      const res = await api.api.papers[":id"].$patch({
        param: { id: paper.id },
        json: { title: trimmedTitle.slice(0, 300), tags },
      });
      if (!res.ok) {
        throw new Error(await readApiError(res, "論文情報の更新に失敗しました"));
      }
      onSaved(paper.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "論文情報の更新に失敗しました");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-paper-modal-title"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !submitting) onClose();
      }}
    >
      <div className="modal-panel">
        <div className="modal-header">
          <h2 id="edit-paper-modal-title">論文情報を編集</h2>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onClose}
            disabled={submitting}
          >
            閉じる
          </button>
        </div>

        <form className="auth-form" onSubmit={handleSubmit}>
          {error && <div className="error-banner">{error}</div>}

          <label className="field">
            <span className="field-label">表示タイトル</span>
            <input
              className="input"
              type="text"
              required
              maxLength={300}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">タグ（カンマ区切り・最大20個）</span>
            <input
              className="input"
              type="text"
              placeholder="例: transformer, 臨床試験, 2026"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
            />
          </label>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.55rem", marginTop: "0.35rem" }}>
            <button type="button" className="btn" onClick={onClose} disabled={submitting}>
              キャンセル
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "保存中..." : "保存する"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
