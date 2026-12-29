import { hc } from "hono/client";
import type { AppType } from "@en-paper2jp/api/app";

export const api = hc<AppType>("/", {
  init: {
    credentials: "include",
  },
});

export async function readApiError(res: Response, fallback: string): Promise<string> {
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
}): Promise<{ paper: { id: string }; jobId: string }> {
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
  if (!res.ok) {
    throw new Error(await readApiError(res, "アップロードに失敗しました"));
  }
  return (await res.json()) as { paper: { id: string }; jobId: string };
}
