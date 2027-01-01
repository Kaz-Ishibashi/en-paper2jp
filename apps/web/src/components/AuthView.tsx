import { useEffect, useState, type FormEvent } from "react";
import type { UserSummary } from "@en-paper2jp/schema";
import { api, readApiError } from "../api/client";

interface AuthViewProps {
  onAuthenticated: (user: UserSummary) => void;
}

export function AuthView({ onAuthenticated }: AuthViewProps) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [inviteRequired, setInviteRequired] = useState(false);
  const [allowedDomains, setAllowedDomains] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    void api.api.auth.config
      .$get()
      .then(async (res) => {
        if (!res.ok || !active) return;
        const data = await res.json();
        if (!active) return;
        setInviteRequired(Boolean(data.inviteRequired));
        setAllowedDomains(Array.isArray(data.allowedEmailDomains) ? data.allowedEmailDomains : []);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  async function handleSubmit(ev: FormEvent) {
    ev.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (mode === "register") {
        const res = await api.api.auth.register.$post({
          json: {
            email,
            displayName,
            password,
            ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
          },
        });
        if (!res.ok) {
          throw new Error(await readApiError(res, "アカウント登録に失敗しました"));
        }
        const data = await res.json();
        onAuthenticated(data.user);
      } else {
        const res = await api.api.auth.login.$post({
          json: { email, password },
        });
        if (!res.ok) {
          throw new Error(await readApiError(res, "ログインに失敗しました"));
        }
        const data = await res.json();
        onAuthenticated(data.user);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "通信エラーが発生しました");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-page">
      <section className="auth-intro">
        <div className="wordmark" style={{ cursor: "default" }}>
          <span className="wordmark-mark">P</span>
          <span>en-paper2jp</span>
        </div>
        <h1>
          固定レイアウトを捨てて、
          <br />
          論文をもっと読みやすく。
        </h1>
        <p>
          英語の理工系・医療系論文PDFをオンプレミス完結で構造化解析し、
          PLaMo 3 Translate による高精度な日英対訳リーダーと
          単一オフラインHTMLへ再構成します。
        </p>
        <ul className="auth-points">
          <li>
            <strong>言及箇所の直下に図表を自動配置</strong>
            本文中の Fig. 1 / Table 2 参照を検出し、視線移動を抑えてその場で確認。
          </li>
          <li>
            <strong>外部LLMへのデータ送信ゼロ</strong>
            研究室GPU上の vLLM + PLaMo 3 Translate で未公開論文も安全に翻訳。
          </li>
          <li>
            <strong>単一の自己完結型オフラインHTML出力</strong>
            Base64画像・MathML数式内蔵で、ブラウザだけでいつでも閲覧・印刷可能。
          </li>
        </ul>
      </section>

      <section className="auth-form-side">
        <div className="auth-card">
          <div className="auth-mode-switch" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "login"}
              className={mode === "login" ? "active" : ""}
              onClick={() => {
                setMode("login");
                setError(null);
              }}
            >
              ログイン
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "register"}
              className={mode === "register" ? "active" : ""}
              onClick={() => {
                setMode("register");
                setError(null);
              }}
            >
              新規登録
            </button>
          </div>

          <form className="auth-form" onSubmit={handleSubmit}>
            {error && <div className="error-banner">{error}</div>}

            <label className="field">
              <span className="field-label">メールアドレス</span>
              <input
                className="input"
                type="email"
                required
                autoComplete="email"
                placeholder="researcher@lab.example.jp"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              {mode === "register" && allowedDomains.length > 0 && (
                <span style={{ fontSize: "0.74rem", color: "var(--ink-faint)" }}>
                  許可ドメイン: {allowedDomains.join(", ")}
                </span>
              )}
            </label>

            {mode === "register" && (
              <label className="field">
                <span className="field-label">表示名</span>
                <input
                  className="input"
                  type="text"
                  required
                  placeholder="例: 石橋 一也"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>
            )}

            <label className="field">
              <span className="field-label">パスワード</span>
              <input
                className="input"
                type="password"
                required
                minLength={mode === "register" ? 8 : 1}
                autoComplete={mode === "register" ? "new-password" : "current-password"}
                placeholder={mode === "register" ? "8文字以上" : ""}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>

            {mode === "register" && inviteRequired && (
              <label className="field">
                <span className="field-label">研究室招待コード</span>
                <input
                  className="input"
                  type="text"
                  required
                  autoComplete="off"
                  placeholder="管理者から共有されたコード"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                />
              </label>
            )}

            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading}
              style={{ marginTop: "0.35rem", padding: "0.62rem 1rem" }}
            >
              {loading
                ? "処理中..."
                : mode === "register"
                  ? "アカウントを作成して始める"
                  : "ログイン"}
            </button>
          </form>
        </div>
      </section>
    </div>
  );
}
