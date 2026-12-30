import type { DocumentIR } from "@en-paper2jp/schema";

const DOI_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/;
const ARXIV_RE = /\barXiv\s*:\s*(\d{4}\.\d{4,5}(?:v\d+)?)\b/i;
const YEAR_RE = /\b(19\d{2}|20\d{2})\b/;

export interface PaperCitationMetadata {
  title: string;
  authors: string[];
  year: number | null;
  doi: string | null;
  arxivId: string | null;
  citeKey: string;
}

const BIBTEX_ESCAPE_MAP: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "&": "\\&",
  "%": "\\%",
  "$": "\\$",
  "#": "\\#",
  "_": "\\_",
  "{": "\\{",
  "}": "\\}",
};

function escapeBibtexValue(value: string): string {
  return value
    .replace(/[\\&%$#_{}]/g, (ch) => BIBTEX_ESCAPE_MAP[ch] ?? ch)
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeBibtexIdentifier(value: string): string {
  return value.replace(/[{}%\\\r\n]/g, "").trim();
}

function slugifyAscii(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function extractAuthorsFromFrontMatter(frontText: string, titleEn: string): string[] {
  const lines = frontText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (line === titleEn.trim()) continue;
    if (/^(doi|http|arxiv|preprint|copyright|correspond|abstract|posted|received|university|department|institute)/i.test(line)) {
      continue;
    }
    if (line.includes("@") || DOI_RE.test(line) || ARXIV_RE.test(line)) continue;
    if (line.length > 260) continue;
    const candidates = line
      .split(/\s*[,;]\s*|\s+and\s+/i)
      .map((s) => s.replace(/[0-9*†‡§¶¹²³]+/g, "").trim())
      .filter((s) => s.length >= 3 && s.length <= 60 && /\s/.test(s) && /^[A-Za-z][A-Za-z .'-]+$/.test(s));
    if (candidates.length >= 1) {
      return candidates.slice(0, 12);
    }
  }
  return [];
}

function buildCiteKey(title: string, authors: string[], year: number | null): string {
  const firstAuthor = authors[0] ?? "";
  const lastName = firstAuthor ? firstAuthor.split(/\s+/).at(-1) ?? "" : "";
  const authorSlug = slugifyAscii(lastName) || "paper";
  const stopWords = new Set(["the", "and", "for", "with", "from", "using", "into", "via", "over", "under"]);
  const titleWord =
    title
      .split(/[^A-Za-z0-9]+/)
      .map((w) => slugifyAscii(w))
      .find((w) => w.length >= 4 && !stopWords.has(w)) ?? "study";
  const yearPart = year ? String(year) : "nd";
  return `${authorSlug}${yearPart}${titleWord}`;
}

export function extractPaperCitationMetadata(
  doc: DocumentIR,
  fallbackYear?: number,
): PaperCitationMetadata {
  const title = (doc.metadata.title_en || "Untitled Paper").trim();
  const frontBlock = doc.blocks.find((b) => b.id === "b_front");
  const headSample = [
    frontBlock?.source_en ?? "",
    ...doc.blocks.slice(0, 4).map((b) => b.source_en),
    doc.metadata.abstract_en,
  ]
    .filter(Boolean)
    .join("\n");

  const doiMatch = DOI_RE.exec(headSample);
  const doi = doiMatch?.[1] ? doiMatch[1].replace(/[.,;)\]]+$/, "") : null;

  const arxivMatch = ARXIV_RE.exec(headSample);
  const arxivId = arxivMatch?.[1] ?? null;

  const yearMatch = YEAR_RE.exec(frontBlock?.source_en ?? "") ?? YEAR_RE.exec(headSample);
  const parsedYear = yearMatch?.[1] ? Number(yearMatch[1]) : NaN;
  const year =
    Number.isFinite(parsedYear) && parsedYear >= 1900 && parsedYear <= 2100
      ? parsedYear
      : fallbackYear ?? null;

  const authors = frontBlock ? extractAuthorsFromFrontMatter(frontBlock.source_en, title) : [];
  const citeKey = buildCiteKey(title, authors, year);

  return { title, authors, year, doi, arxivId, citeKey };
}

export function generateBibtex(
  doc: DocumentIR,
  fallbackYear?: number,
): { bibtex: string; citeKey: string; doi: string | null; arxivId: string | null } {
  const meta = extractPaperCitationMetadata(doc, fallbackYear);
  const entryType = meta.arxivId && !meta.doi ? "misc" : "article";
  const fields: Array<[string, string]> = [["title", `{${escapeBibtexValue(meta.title)}}`]];

  if (meta.authors.length > 0) {
    fields.push(["author", meta.authors.map(escapeBibtexValue).join(" and ")]);
  }
  if (meta.year !== null) {
    fields.push(["year", String(meta.year)]);
  }
  if (meta.doi) {
    fields.push(["doi", sanitizeBibtexIdentifier(meta.doi)]);
  }
  if (meta.arxivId) {
    const safeArxiv = sanitizeBibtexIdentifier(meta.arxivId);
    fields.push(["eprint", safeArxiv]);
    fields.push(["archivePrefix", "arXiv"]);
    if (!meta.doi) {
      fields.push(["howpublished", `arXiv:${safeArxiv}`]);
    }
  }
  fields.push(["note", `Translated via en-paper2jp (${doc.metadata.page_count} pages)`]);

  const body = fields.map(([k, v]) => `  ${k} = {${v}},`).join("\n");
  const bibtex = `@${entryType}{${meta.citeKey},\n${body}\n}`;

  return {
    bibtex,
    citeKey: meta.citeKey,
    doi: meta.doi,
    arxivId: meta.arxivId,
  };
}
