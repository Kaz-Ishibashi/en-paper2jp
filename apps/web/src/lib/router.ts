export type ScopeFilter = "mine" | "lab" | "all";

export type AppRoute =
  | {
      kind: "library";
      scope: ScopeFilter;
      q: string;
      tag: string;
      fav: boolean;
      page?: number;
    }
  | {
      kind: "glossaries";
      glossaryId: string | null;
    }
  | {
      kind: "paper";
      paperId: string;
    };

export function parseRoute(pathname: string, search: string): AppRoute {
  const params = new URLSearchParams(search);
  const paperMatch = /^\/papers\/([^/]+)\/?$/.exec(pathname);
  if (paperMatch && paperMatch[1]) {
    return { kind: "paper", paperId: decodeURIComponent(paperMatch[1]) };
  }
  if (pathname === "/glossaries" || pathname === "/glossaries/") {
    return { kind: "glossaries", glossaryId: params.get("id") || null };
  }
  const rawScope = params.get("scope");
  const scope: ScopeFilter =
    rawScope === "lab" || rawScope === "all" ? rawScope : "mine";
  const rawPage = Number(params.get("page") ?? "1");
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  return {
    kind: "library",
    scope,
    q: params.get("q") ?? "",
    tag: params.get("tag") ?? "",
    fav: params.get("fav") === "true",
    page,
  };
}

export function buildRouteUrl(route: AppRoute): string {
  if (route.kind === "paper") {
    return `/papers/${encodeURIComponent(route.paperId)}`;
  }
  if (route.kind === "glossaries") {
    const p = new URLSearchParams();
    if (route.glossaryId) p.set("id", route.glossaryId);
    const qs = p.toString();
    return qs ? `/glossaries?${qs}` : "/glossaries";
  }
  const p = new URLSearchParams();
  if (route.scope !== "mine") p.set("scope", route.scope);
  if (route.q.trim()) p.set("q", route.q.trim());
  if (route.tag) p.set("tag", route.tag);
  if (route.fav) p.set("fav", "true");
  if (route.page && route.page > 1) p.set("page", String(route.page));
  const qs = p.toString();
  return qs ? `/?${qs}` : "/";
}

export function canNavigateBackInApp(): boolean {
  return Boolean((window.history.state as { fromApp?: boolean } | null)?.fromApp);
}

export function navigateTo(route: AppRoute, options?: { replace?: boolean }): void {
  const url = buildRouteUrl(route);
  const current = window.location.pathname + window.location.search;
  if (url === current) return;
  if (options?.replace) {
    window.history.replaceState({ fromApp: canNavigateBackInApp() }, "", url);
  } else {
    window.history.pushState({ fromApp: true }, "", url);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}
