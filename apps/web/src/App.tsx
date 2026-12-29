import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api/client";
import { AuthView } from "./components/AuthView";
import { GlossaryView } from "./components/GlossaryView";
import { LibraryView } from "./components/LibraryView";
import { ReaderView } from "./components/ReaderView";
import { TopNav } from "./components/TopNav";

export function App() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<"library" | "glossaries">("library");
  const [openPaperId, setOpenPaperId] = useState<string | null>(null);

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

  if (meQuery.isLoading) {
    return (
      <div className="workspace-container">
        <div className="empty-state">起動中...</div>
      </div>
    );
  }

  const user = meQuery.data;
  if (!user) {
    return (
      <AuthView
        onAuthenticated={(loggedInUser) => {
          queryClient.setQueryData(["me"], loggedInUser);
        }}
      />
    );
  }

  async function handleLogout() {
    await api.api.auth.logout.$post();
    setOpenPaperId(null);
    queryClient.clear();
    queryClient.setQueryData(["me"], null);
  }

  if (openPaperId) {
    return <ReaderView paperId={openPaperId} onBack={() => setOpenPaperId(null)} />;
  }

  return (
    <div className="app-shell">
      <TopNav
        user={user}
        activeTab={activeTab}
        onNavigate={(tab) => setActiveTab(tab)}
        onLogout={() => {
          void handleLogout();
        }}
      />
      {activeTab === "library" ? (
        <LibraryView onOpenPaper={(id) => setOpenPaperId(id)} />
      ) : (
        <GlossaryView />
      )}
    </div>
  );
}
