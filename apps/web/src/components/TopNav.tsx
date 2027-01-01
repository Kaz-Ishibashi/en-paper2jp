import type { UserSummary } from "@en-paper2jp/schema";

interface TopNavProps {
  user: UserSummary;
  activeTab: "library" | "glossaries";
  activeJobCount?: number;
  onNavigate: (tab: "library" | "glossaries") => void;
  onOpenPasswordModal: () => void;
  onLogout: () => void;
}

export function TopNav({
  user,
  activeTab,
  activeJobCount = 0,
  onNavigate,
  onOpenPasswordModal,
  onLogout,
}: TopNavProps) {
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
              aria-current={activeTab === "library" ? "page" : undefined}
              onClick={() => onNavigate("library")}
            >
              論文ライブラリ
            </button>
            <button
              type="button"
              className={`nav-tab ${activeTab === "glossaries" ? "active" : ""}`}
              aria-current={activeTab === "glossaries" ? "page" : undefined}
              onClick={() => onNavigate("glossaries")}
            >
              専門用語集
            </button>
          </nav>
        </div>

        <div className="nav-right">
          {activeJobCount > 0 && (
            <button
              type="button"
              className="active-jobs-pill"
              onClick={() => onNavigate("library")}
              title="処理中の論文を表示"
            >
              <span className="active-dot" aria-hidden="true" />
              処理中 {activeJobCount}件
            </button>
          )}
          <span className="user-label">{user.displayName}</span>
          <button type="button" className="btn btn-sm" onClick={onOpenPasswordModal}>
            パスワード変更
          </button>
          <button type="button" className="btn btn-sm" onClick={onLogout}>
            ログアウト
          </button>
        </div>
      </div>
    </header>
  );
}
