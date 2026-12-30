import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { GlossarySummary } from "@en-paper2jp/schema";
import { uploadPaperPdf } from "../api/client";

const MAX_PDF_BYTES = 50 * 1024 * 1024;

export interface UploadBatchSummary {
  count: number;
  instantCount: number;
  reusedCount: number;
  firstPaperId: string;
}

interface UploadModalProps {
  open: boolean;
  glossaries: GlossarySummary[];
  onClose: () => void;
  onUploaded: (summary: UploadBatchSummary) => void;
}

export function UploadModal({
  open,
  glossaries,
  onClose,
  onUploaded,
}: UploadModalProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("");
  const [style, setStyle] = useState<"plain" | "polite">("plain");
  const [glossaryId, setGlossaryId] = useState<string>("");
  const [tags, setTags] = useState("");
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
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

  function addFiles(candidates: FileList | File[]) {
    const incoming = Array.from(candidates);
    if (incoming.length === 0) return;

    const valid: File[] = [];
    const rejected: string[] = [];
    for (const candidate of incoming) {
      if (!candidate.name.toLowerCase().endsWith(".pdf")) {
        rejected.push(`${candidate.name}（.pdf以外は不可）`);
        continue;
      }
      if (candidate.size === 0) {
        rejected.push(`${candidate.name}（空ファイル）`);
        continue;
      }
      if (candidate.size > MAX_PDF_BYTES) {
        rejected.push(`${candidate.name}（50MB超過）`);
        continue;
      }
      valid.push(candidate);
    }

    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}`));
      const next = [...prev];
      for (const f of valid) {
        const key = `${f.name}:${f.size}`;
        if (!seen.has(key)) {
          seen.add(key);
          next.push(f);
        }
      }
      if (next.length === 1 && prev.length === 0 && !title.trim()) {
        setTitle(next[0]!.name.replace(/\.pdf$/i, ""));
      } else if (next.length > 1) {
        setTitle("");
      }
      return next;
    });

    if (rejected.length > 0) {
      setError(`除外されたファイル: ${rejected.join("、")}`);
    } else {
      setError(null);
    }
  }

  function removeFile(target: File) {
    setFiles((prev) => {
      const next = prev.filter((f) => !(f.name === target.name && f.size === target.size));
      if (next.length === 1) {
        setTitle(next[0]!.name.replace(/\.pdf$/i, ""));
      }
      return next;
    });
  }

  function handleDrop(ev: DragEvent<HTMLDivElement>) {
    ev.preventDefault();
    setDragging(false);
    addFiles(ev.dataTransfer.files);
  }

  async function handleSubmit(ev: FormEvent) {
    ev.preventDefault();
    if (files.length === 0) {
      setError("PDFファイルを選択してください。");
      return;
    }
    setError(null);
    setSubmitting(true);

    const batch = [...files];
    const validGlossaryId =
      glossaryId && glossaries.some((g) => g.id === glossaryId) ? glossaryId : null;
    let succeeded = 0;
    let instantCount = 0;
    let reusedCount = 0;
    let firstPaperId = "";
    const failedFiles: File[] = [];
    const failedMessages: string[] = [];

    try {
      for (let i = 0; i < batch.length; i++) {
        const f = batch[i]!;
        setProgressText(
          batch.length > 1 ? `送信中 (${i + 1} / ${batch.length}): ${f.name}` : "送信中...",
        );
        try {
          const res = await uploadPaperPdf({
            file: f,
            title: batch.length === 1 ? title : "",
            translationStyle: style,
            glossaryId: validGlossaryId,
            tags,
          });
          succeeded += 1;
          if (!firstPaperId) firstPaperId = res.paper.id;
          if (res.instantReady) instantCount += 1;
          else if (res.reused) reusedCount += 1;
        } catch (err) {
          failedFiles.push(f);
          failedMessages.push(
            `${f.name}: ${err instanceof Error ? err.message : "アップロード失敗"}`,
          );
        }
      }

      if (succeeded > 0) {
        onUploaded({ count: succeeded, instantCount, reusedCount, firstPaperId });
      }

      if (failedFiles.length > 0) {
        setFiles(failedFiles);
        setError(
          `${succeeded > 0 ? `${succeeded}件成功 / ` : ""}${failedFiles.length}件失敗 — ${failedMessages.join(" / ")}`,
        );
      } else {
        onClose();
      }
    } finally {
      setProgressText(null);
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
              multiple
              accept="application/pdf,.pdf"
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = "";
              }}
            />
            {files.length === 0 ? (
              <>
                <strong>PDFファイルをドロップ、またはクリックして選択（複数可）</strong>
                <span>各ファイル最大 50MB · 同一PDFはSHA-256で自動再利用</span>
              </>
            ) : (
              <>
                <strong>{files.length} 件のPDFを選択中</strong>
                <span>ドロップまたはクリックして追加選択できます</span>
              </>
            )}
          </div>

          {files.length > 0 && (
            <ul className="upload-file-list" aria-label="選択中のPDF一覧">
              {files.map((f) => (
                <li key={`${f.name}:${f.size}`} className="upload-file-item">
                  <span className="upload-file-name">{f.name}</span>
                  <span className="upload-file-size">{(f.size / 1024 / 1024).toFixed(2)} MB</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={submitting}
                    aria-label={`${f.name} を削除`}
                    onClick={() => removeFile(f)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}

          {files.length === 1 && (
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
          )}

          {files.length >= 2 && (
            <p className="page-subtitle" style={{ margin: 0, fontSize: "0.78rem" }}>
              {files.length} 件のPDFを一括アップロードします（タイトルは各ファイル名、文体・用語集・タグは共通適用）。
            </p>
          )}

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
            <button type="submit" className="btn btn-primary" disabled={submitting || files.length === 0}>
              {progressText
                ? progressText
                : files.length > 1
                  ? `${files.length} 件をキューに追加して翻訳開始`
                  : "キューに追加して翻訳開始"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
