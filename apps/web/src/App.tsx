import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, setUnauthorizedHandler } from "./api/client";
import { AuthView } from "./components/AuthView";
import { GlossaryView } from "./components/GlossaryView";
import { LibraryView } from "./components/LibraryView";
import { PasswordModal } from "./components/PasswordModal";
import { ReaderView } from "./components/ReaderView";
import { TopNav } from "./components/TopNav";
import { canNavigateBackInApp, navigateTo, parseRoute, type AppRoute } from "./lib/router";

const ACTIVE_STATUSES = new Set(["queued", "parsing", "translating"]);

export function App() {
  const queryClient = useQueryClient();
  const [route, setRoute] = useState<AppRoute>(() =>
    parseRoute(window.location.pathname, window.location.search),
  );
  const [toast, setToast] = useState<{ text: string; paperId?: string } | null>(null);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const prevStatusRef = useRef<Map<string, string>>(new Map());
  const prevUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    const onPop = () => {
      setRoute(parseRoute(window.location.pathname, window.location.search));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      queryClient.clear();
      prevStatusRef.current.clear();
      prevUserIdRef.current = null;
      queryClient.setQueryData(["me"], null);
      navigateTo({ kind: "library", scope: "mine", q: "", tag: "", fav: false }, { replace: true });
    });
    return () => setUnauthorizedHandler(null);
  }, [queryClient]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const meQuery = useQuery({
    queryKey: ["me"],
    retry: false,
    queryFn: async () => {
      const res = await api.api.auth.me.$get();
      if (res.status === 401) return null;
      if (!res.ok) throw new Error("認証状態の確認に失敗しました");
      return (await res.json()).user;
    },
  });

  const user = meQuery.data ?? null;

  // Prevent cross-user cache/route leaks on shared lab workstations when a session expires.
  useEffect(() => {
    if (meQuery.isLoading || meQuery.isError) return;
    if (!user && prevUserIdRef.current !== null) {
      queryClient.clear();
      prevStatusRef.current.clear();
      prevUserIdRef.current = null;
      queryClient.setQueryData(["me"], null);
      navigateTo({ kind: "library", scope: "mine", q: "", tag: "", fav: false }, { replace: true });
    } else if (user && prevUserIdRef.current && prevUserIdRef.current !== user.id) {
      queryClient.clear();
      prevStatusRef.current.clear();
      prevUserIdRef.current = user.id;
      navigateTo({ kind: "library", scope: "mine", q: "", tag: "", fav: false }, { replace: true });
    } else if (user) {
      prevUserIdRef.current = user.id;
    }
  }, [meQuery.isLoading, meQuery.isError, user, queryClient]);

  // Global background job monitor for TopNav badge & completion toast.
  const activeMonitorQuery = useQuery({
    queryKey: ["papers-monitor", user?.id],
    enabled: Boolean(user),
    queryFn: async () => {
      const res = await api.api.papers.$get({ query: { scope: "mine" } });
      if (!res.ok) return [];
      return (await res.json()).papers;
    },
    refetchInterval: (query) => {
      const list = query.state.data ?? [];
      return list.some((p) => ACTIVE_STATUSES.has(p.status)) ? 3000 : 15000;
    },
  });

  const monitoredPapers = activeMonitorQuery.data ?? [];
  const activeJobCount = monitoredPapers.filter((p) => ACTIVE_STATUSES.has(p.status)).length;

  useEffect(() => {
    const prev = prevStatusRef.current;
    for (const p of monitoredPapers) {
      const oldStatus = prev.get(p.id);
      if (oldStatus && ACTIVE_STATUSES.has(oldStatus) && p.status === "ready") {
        setToast({ text: `「${p.title}」の翻訳が完了しました`, paperId: p.id });
        void queryClient.invalidateQueries({ queryKey: ["papers"] });
      }
      prev.set(p.id, p.status);
    }
  }, [monitoredPapers, queryClient]);

  if (meQuery.isLoading) {
    return (
      <div className="workspace-container">
        <div className="empty-state">起動中...</div>
      </div>
    );
  }

  if (meQuery.isError) {
    return (
      <div className="workspace-container">
        <div className="error-banner" style={{ marginBottom: "1rem" }}>
          サーバーに接続できませんでした。しばらく待ってから再試行してください。
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            void meQuery.refetch();
          }}
        >
          再試行
        </button>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthView
        onAuthenticated={(loggedInUser) => {
          queryClient.clear();
          prevStatusRef.current.clear();
          prevUserIdRef.current = loggedInUser.id;
          queryClient.setQueryData(["me"], loggedInUser);
          navigateTo(
            { kind: "library", scope: "mine", q: "", tag: "", fav: false },
            { replace: true },
          );
        }}
      />
    );
  }

  async function handleLogout() {
    try {
      await api.api.auth.logout.$post();
    } catch {
      // Clear local session state even if network request fails
    } finally {
      queryClient.clear();
      prevStatusRef.current.clear();
      prevUserIdRef.current = null;
      queryClient.setQueryData(["me"], null);
      navigateTo(
        { kind: "library", scope: "mine", q: "", tag: "", fav: false },
        { replace: true },
      );
    }
  }

  if (route.kind === "paper") {
    return (
      <>
        <ReaderView
          key={route.paperId}
          paperId={route.paperId}
          onBack={() => {
            if (canNavigateBackInApp()) {
              window.history.back();
            } else {
              navigateTo({ kind: "library", scope: "mine", q: "", tag: "", fav: false });
            }
          }}
        />
        {toast && (
          <div className="toast-bar" role="status" aria-live="polite">
            <span>{toast.text}</span>
            {toast.paperId && toast.paperId !== route.paperId && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const id = toast.paperId!;
                  setToast(null);
                  navigateTo({ kind: "paper", paperId: id });
                }}
              >
                開く
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={() => setToast(null)}>
              閉じる
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <div className="app-shell">
      <TopNav
        user={user}
        activeTab={route.kind === "glossaries" ? "glossaries" : "library"}
        activeJobCount={activeJobCount}
        onNavigate={(tab) => {
          if (tab === "glossaries") {
            navigateTo({ kind: "glossaries", glossaryId: null });
          } else {
            navigateTo({ kind: "library", scope: "mine", q: "", tag: "", fav: false });
          }
        }}
        onOpenPasswordModal={() => setPasswordModalOpen(true)}
        onLogout={() => {
          void handleLogout();
        }}
      />
      {route.kind === "glossaries" ? (
        <GlossaryView
          selectedId={route.glossaryId}
          onSelectGlossary={(id) => navigateTo({ kind: "glossaries", glossaryId: id }, { replace: true })}
        />
      ) : (
        <LibraryView
          route={route}
          onUpdateRoute={(next, replace) => navigateTo(next, { replace })}
          onOpenPaper={(id) => navigateTo({ kind: "paper", paperId: id })}
          onNotify={(text, paperId) => setToast({ text, paperId })}
        />
      )}
      <PasswordModal
        open={passwordModalOpen}
        onClose={() => setPasswordModalOpen(false)}
        onChanged={() => {
          setToast({ text: "パスワードを変更しました（他端末のセッションは終了されました）" });
        }}
      />
      {toast && (
        <div className="toast-bar" role="status" aria-live="polite">
          <span>{toast.text}</span>
          {toast.paperId && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const id = toast.paperId!;
                setToast(null);
                navigateTo({ kind: "paper", paperId: id });
              }}
            >
              開く
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={() => setToast(null)}>
            閉じる
          </button>
        </div>
      )}
    </div>
  );
}
