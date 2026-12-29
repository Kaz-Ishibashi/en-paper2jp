import type { UserSummary } from "@en-paper2jp/schema";

interface TopNavProps {
  user: UserSummary;
  activeTab: "library" | "glossaries";
  onNavigate: (tab: "library" | "glossaries") => void;
  onLogout: () => void;
}

export function TopNav({ user, activeTab, onNavigate, onLogout }: TopNavProps) {
  return (
    <header className="top-nav">
      <div className="top-nav-inner">
        <div className="nav-left">
          <button
            type="button"
            className="wordmark"
            onClick={() => onNavigate("library")}
          >
            <span className="wordmark-mark">P</span>
            <span>en-paper2jp</span>
          </button>

          <nav className="nav-tabs" aria-label="メインナビゲーション">
            <button
              type="button"
              className={`nav-tab ${activeTab === "library" ? "active" : ""}`}
              onClick={() => onNavigate("library")}
            >
              論文ライブラリ
            </button>
            <button
              type="button"
              className={`nav-tab ${activeTab === "glossaries" ? "active" : ""}`}
              onClick={() => onNavigate("glossaries")}
            >
              専門用語集
            </button>
          </nav>
        </div>

        <div className="nav-right">
          <span className="user-label">{user.displayName}</span>
          <button type="button" className="btn btn-sm" onClick={onLogout}>
            ログアウト
          </button>
        </div>
      </div>
    </header>
  );
}
