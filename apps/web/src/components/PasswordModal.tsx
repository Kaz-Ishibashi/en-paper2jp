import { useEffect, useState, type FormEvent } from "react";
import { api, readApiError } from "../api/client";

interface PasswordModalProps {
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}

export function PasswordModal({ open, onClose, onChanged }: PasswordModalProps) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setError(null);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [open, submitting, onClose]);

  if (!open) return null;

  async function handleSubmit(ev: FormEvent) {
    ev.preventDefault();
    if (newPassword.length < 8) {
      setError("新しいパスワードは8文字以上にしてください。");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("新しいパスワード（確認）が一致しません。");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.api.auth.password.$post({
        json: { currentPassword, newPassword },
      });
      if (!res.ok) {
        throw new Error(await readApiError(res, "パスワードの変更に失敗しました"));
      }
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "パスワードの変更に失敗しました");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="password-modal-title"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !submitting) onClose();
      }}
    >
      <div className="modal-panel">
        <div className="modal-header">
          <h2 id="password-modal-title">パスワード変更</h2>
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
          変更すると他の端末・ブラウザのログインセッションはすべて無効化されます。
        </p>

        <form className="auth-form" onSubmit={handleSubmit}>
          {error && <div className="error-banner">{error}</div>}

          <label className="field">
            <span className="field-label">現在のパスワード</span>
            <input
              className="input"
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">新しいパスワード</span>
            <input
              className="input"
              type="password"
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              placeholder="8文字以上"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">新しいパスワード（確認）</span>
            <input
              className="input"
              type="password"
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </label>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.55rem", marginTop: "0.35rem" }}>
            <button type="button" className="btn" onClick={onClose} disabled={submitting}>
              キャンセル
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "変更中..." : "パスワードを変更"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
