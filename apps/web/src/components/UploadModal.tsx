import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { GlossarySummary } from "@en-paper2jp/schema";
import { uploadPaperPdf } from "../api/client";

const MAX_PDF_BYTES = 50 * 1024 * 1024;

interface UploadModalProps {
  open: boolean;
  glossaries: GlossarySummary[];
  onClose: () => void;
  onUploaded: (info: { paperId: string; instantReady?: boolean; reused?: boolean }) => void;
}

export function UploadModal({
  open,
  glossaries,
  onClose,
  onUploaded,
}: UploadModalProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [style, setStyle] = useState<"plain" | "polite">("plain");
  const [glossaryId, setGlossaryId] = useState<string>("");
  const [tags, setTags] = useState("");
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  function pickFile(candidate: File | undefined) {
    if (!candidate) return;
    if (!candidate.name.toLowerCase().endsWith(".pdf")) {
      setError("PDFファイル（.pdf）のみアップロードできます。");
      return;
    }
    if (candidate.size === 0) {
      setError("空のファイルはアップロードできません。");
      return;
    }
    if (candidate.size > MAX_PDF_BYTES) {
      setError("ファイルサイズが上限（50MB）を超えています。");
      return;
    }
    setError(null);
    setFile(candidate);
    if (!title.trim()) {
      setTitle(candidate.name.replace(/\.pdf$/i, ""));
    }
  }

  function handleDrop(ev: DragEvent<HTMLDivElement>) {
    ev.preventDefault();
    setDragging(false);
    pickFile(ev.dataTransfer.files[0]);
  }

  async function handleSubmit(ev: FormEvent) {
    ev.preventDefault();
    if (!file) {
      setError("PDFファイルを選択してください。");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const res = await uploadPaperPdf({
        file,
        title,
        translationStyle: style,
        glossaryId: glossaryId && glossaries.some((g) => g.id === glossaryId) ? glossaryId : null,
        tags,
      });
      onUploaded({
        paperId: res.paper.id,
        instantReady: res.instantReady,
        reused: res.reused,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "アップロードに失敗しました");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-modal-title"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !submitting) onClose();
      }}
    >
      <div className="modal-panel">
        <div className="modal-header">
          <h2 id="upload-modal-title">英語論文PDFをアップロード</h2>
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

          <div
            className={`dropzone ${dragging ? "dragging" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                inputRef.current?.click();
              }
            }}
          >
            <input
              ref={inputRef}
              type="file"
              accept="application/pdf,.pdf"
              style={{ display: "none" }}
              onChange={(e) => pickFile(e.target.files?.[0])}
            />
            {file ? (
              <>
                <strong>{file.name}</strong>
                <span>{(file.size / 1024 / 1024).toFixed(2)} MB — クリックして変更</span>
              </>
            ) : (
              <>
                <strong>PDFファイルをドロップ、またはクリックして選択</strong>
                <span>最大 50MB · 理工系・医療系の2段組み論文にも対応（同一PDFは自動再利用）</span>
              </>
            )}
          </div>

          <label className="field">
            <span className="field-label">表示タイトル（任意）</span>
            <input
              className="input"
              type="text"
              placeholder="未入力時はファイル名を使用"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
            <label className="field">
              <span className="field-label">日本語の文体</span>
              <select
                className="select"
                value={style}
                onChange={(e) => setStyle(e.target.value as "plain" | "polite")}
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
          </div>

          <label className="field">
            <span className="field-label">タグ（カンマ区切り・任意）</span>
            <input
              className="input"
              type="text"
              placeholder="例: transformer, 臨床試験, 2026"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </label>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.55rem", marginTop: "0.35rem" }}>
            <button type="button" className="btn" onClick={onClose} disabled={submitting}>
              キャンセル
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting || !file}>
              {submitting ? "送信中..." : "キューに追加して翻訳開始"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
