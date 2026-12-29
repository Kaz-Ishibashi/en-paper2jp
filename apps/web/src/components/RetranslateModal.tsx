import { useEffect, useState, type FormEvent } from "react";
import type { GlossarySummary, TranslationStyle } from "@en-paper2jp/schema";

interface RetranslateModalProps {
  open: boolean;
  paperTitle: string;
  initialStyle: TranslationStyle;
  initialGlossaryId: string | null;
  glossaries: GlossarySummary[];
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: {
    translationStyle: TranslationStyle;
    glossaryId: string | null;
    forceReparse?: boolean;
  }) => void;
}

export function RetranslateModal({
  open,
  paperTitle,
  initialStyle,
  initialGlossaryId,
  glossaries,
  submitting,
  error,
  onClose,
  onSubmit,
}: RetranslateModalProps) {
  const validInitialGlossary =
    initialGlossaryId && glossaries.some((g) => g.id === initialGlossaryId)
      ? initialGlossaryId
      : "";
  const [style, setStyle] = useState<TranslationStyle>(initialStyle);
  const [glossaryId, setGlossaryId] = useState<string>(validInitialGlossary);
  const [forceReparse, setForceReparse] = useState(false);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, submitting, onClose]);

  if (!open) return null;

  function handleSubmit(ev: FormEvent) {
    ev.preventDefault();
    onSubmit({
      translationStyle: style,
      glossaryId: glossaryId && glossaries.some((g) => g.id === glossaryId) ? glossaryId : null,
      forceReparse,
    });
  }

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="retranslate-modal-title"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !submitting) onClose();
      }}
    >
      <div className="modal-panel">
        <div className="modal-header">
          <h2 id="retranslate-modal-title">論文全体を再翻訳</h2>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onClose}
            disabled={submitting}
          >
            閉じる
          </button>
        </div>

        <p className="page-subtitle" style={{ marginBottom: "1rem" }}>
          「{paperTitle}」の解析済み構造（<code>block_id</code>）を維持したまま、新しい文体・用語集で再翻訳します。既存のハイライトと研究メモは保持されます。
        </p>

        <form className="auth-form" onSubmit={handleSubmit}>
          {error && <div className="error-banner">{error}</div>}

          <label className="field">
            <span className="field-label">日本語の文体</span>
            <select
              className="select"
              value={style}
              onChange={(e) => setStyle(e.target.value as TranslationStyle)}
            >
              <option value="plain">だ・である調（論文標準）</option>
              <option value="polite">です・ます調</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">専門用語集（Glossary）</span>
            <select
              className="select"
              value={glossaryId}
              onChange={(e) => setGlossaryId(e.target.value)}
            >
              <option value="">適用しない</option>
              {glossaries.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.visibility === "lab" && !g.isOwner ? "[研究室共有] " : ""}
                  {g.name}（{g.entryCount}語）
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: "0.5rem", fontSize: "0.84rem", color: "var(--ink-secondary)", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={forceReparse}
              onChange={(e) => setForceReparse(e.target.checked)}
            />
            PDF構造解析からやり直す（パーサー更新時のみ推奨）
          </label>

          <div
            style={{
              display: "flex",
              justifyContent: "flex-end",
              gap: "0.55rem",
              marginTop: "0.35rem",
            }}
          >
            <button
              type="button"
              className="btn"
              onClick={onClose}
              disabled={submitting}
            >
              キャンセル
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "キューへ投入中..." : "再翻訳を開始"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
