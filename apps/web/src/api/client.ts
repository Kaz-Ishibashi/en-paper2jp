import { hc } from "hono/client";
import type { AppType } from "@en-paper2jp/api/app";

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export const api = hc<AppType>("/", {
  init: {
    credentials: "include",
  },
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await fetch(input, init);
    if (res.status === 401) {
      const urlStr = typeof input === "string" ? input : input.toString();
      if (!urlStr.includes("/api/auth/login") && !urlStr.includes("/api/auth/register") && !urlStr.includes("/api/auth/me")) {
        unauthorizedHandler?.();
      }
    }
    return res;
  },
});

export async function readApiError(res: Response, fallback: string): Promise<string> {
  if (res.status === 413) {
    return "ファイルサイズが上限（50MB）を超えています。";
  }
  try {
    const data = (await res.json()) as { error?: string };
    return data.error || fallback;
  } catch {
    return fallback;
  }
}

export async function uploadPaperPdf(params: {
  file: File;
  title: string;
  translationStyle: "plain" | "polite";
  glossaryId: string | null;
  tags: string;
}): Promise<{
  paper: { id: string; status: string };
  jobId: string;
  reused?: boolean;
  instantReady?: boolean;
}> {
  const form = new FormData();
  form.append("file", params.file);
  if (params.title.trim()) form.append("title", params.title.trim());
  form.append("translationStyle", params.translationStyle);
  if (params.glossaryId) form.append("glossaryId", params.glossaryId);
  if (params.tags.trim()) form.append("tags", params.tags.trim());

  const res = await fetch("/api/papers", {
    method: "POST",
    credentials: "include",
    body: form,
  });
  if (res.status === 401) {
    unauthorizedHandler?.();
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "アップロードに失敗しました"));
  }
  return (await res.json()) as {
    paper: { id: string; status: string };
    jobId: string;
    reused?: boolean;
    instantReady?: boolean;
  };
}

export async function downloadExportHtml(
  paperId: string,
  options?: { includeNotes?: boolean; fallbackTitle?: string },
): Promise<void> {
  const includeNotes = options?.includeNotes ?? true;
  const qs = includeNotes ? "" : "?includeNotes=false";
  const res = await fetch(`/api/papers/${encodeURIComponent(paperId)}/export.html${qs}`, {
    credentials: "include",
  });
  if (res.status === 401) {
    unauthorizedHandler?.();
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "オフラインHTMLの出力に失敗しました"));
  }

  const blob = await res.blob();
  const disp = res.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/i.exec(disp);
  const filename =
    match?.[1] || `${(options?.fallbackTitle || "paper").replace(/[^a-zA-Z0-9._-]+/g, "_")}.bilingual.html`;

  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export async function fetchExportMarkdown(
  paperId: string,
  options: { mode: "full" | "notes"; includeNotes?: boolean; download?: boolean },
): Promise<{ content: string; filename: string }> {
  const params = new URLSearchParams();
  params.set("mode", options.mode);
  if (options.includeNotes === false) params.set("includeNotes", "false");
  if (options.download) params.set("download", "true");

  const res = await fetch(
    `/api/papers/${encodeURIComponent(paperId)}/export.md?${params.toString()}`,
    { credentials: "include" },
  );
  if (res.status === 401) {
    unauthorizedHandler?.();
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "Markdown出力に失敗しました"));
  }
  const content = await res.text();
  const disp = res.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/i.exec(disp);
  const filename =
    match?.[1] || `paper.${options.mode === "notes" ? "notes" : "bilingual"}.md`;
  return { content, filename };
}

export async function downloadExportMarkdown(
  paperId: string,
  options: { mode: "full" | "notes"; includeNotes?: boolean },
): Promise<void> {
  const { content, filename } = await fetchExportMarkdown(paperId, {
    ...options,
    download: true,
  });
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export async function downloadGlossaryFile(
  glossaryId: string,
  format: "csv" | "tsv",
): Promise<void> {
  const res = await fetch(
    `/api/glossaries/${encodeURIComponent(glossaryId)}/export?format=${format}`,
    { credentials: "include" },
  );
  if (res.status === 401) {
    unauthorizedHandler?.();
  }
  if (!res.ok) {
    throw new Error(await readApiError(res, "用語集の出力に失敗しました"));
  }
  const blob = await res.blob();
  const disp = res.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/i.exec(disp);
  const filename = match?.[1] || `glossary.${format}`;
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
