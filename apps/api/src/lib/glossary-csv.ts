export interface ParsedGlossaryRow {
  sourceTerm: string;
  targetTerm: string;
  note: string;
}

export interface GlossaryImportParseResult {
  entries: ParsedGlossaryRow[];
  skipped: Array<{ line: number; reason: string }>;
}

const HEADER_SOURCE = new Set(["source", "sourceterm", "source_term", "en", "english", "原語", "英語"]);
const HEADER_TARGET = new Set(["target", "targetterm", "target_term", "ja", "jp", "japanese", "訳語", "日本語"]);

function parseDelimitedLine(line: string, delimiter: string): string[] {
  if (delimiter === "\t") {
    return line.split("\t");
  }
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function detectDelimiter(content: string, format: "auto" | "csv" | "tsv"): string {
  if (format === "tsv") return "\t";
  if (format === "csv") return ",";
  const firstNonEmpty = content.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  if (firstNonEmpty.includes("\t")) return "\t";
  return ",";
}

export function parseGlossaryDelimited(
  rawContent: string,
  format: "auto" | "csv" | "tsv" = "auto",
): GlossaryImportParseResult {
  const content = rawContent.replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(content, format);
  const lines = content.split(/\r?\n/);

  const skipped: Array<{ line: number; reason: string }> = [];
  const bySource = new Map<string, ParsedGlossaryRow>();
  let checkedHeader = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? "";
    if (!rawLine.trim()) continue;
    const cols = parseDelimitedLine(rawLine, delimiter);
    const sourceTerm = (cols[0] ?? "").trim();
    const targetTerm = (cols[1] ?? "").trim();
    const note = (cols[2] ?? "").trim();

    if (!checkedHeader) {
      checkedHeader = true;
      const sNorm = sourceTerm.toLowerCase().replace(/\s+/g, "");
      const tNorm = targetTerm.toLowerCase().replace(/\s+/g, "");
      if (HEADER_SOURCE.has(sNorm) && HEADER_TARGET.has(tNorm)) {
        continue;
      }
    }

    if (!sourceTerm || !targetTerm) {
      skipped.push({ line: idx + 1, reason: "原語または訳語が空です" });
      continue;
    }
    if (sourceTerm.length > 120 || targetTerm.length > 120) {
      skipped.push({ line: idx + 1, reason: "原語・訳語は120文字以内にしてください" });
      continue;
    }
    if (note.length > 300) {
      skipped.push({ line: idx + 1, reason: "メモは300文字以内にしてください" });
      continue;
    }

    // Last-wins deduplication within the imported file
    bySource.set(sourceTerm, { sourceTerm, targetTerm, note });
  }

  return {
    entries: Array.from(bySource.values()),
    skipped,
  };
}

function escapeDelimitedField(value: string, delimiter: string): string {
  if (delimiter === "\t") {
    return value.replace(/[\t\r\n]+/g, " ");
  }
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeGlossaryDelimited(
  entries: Array<{ sourceTerm: string; targetTerm: string; note: string }>,
  format: "csv" | "tsv",
): string {
  const delimiter = format === "tsv" ? "\t" : ",";
  const lines = [["source", "target", "note"].join(delimiter)];
  for (const e of entries) {
    lines.push(
      [
        escapeDelimitedField(e.sourceTerm, delimiter),
        escapeDelimitedField(e.targetTerm, delimiter),
        escapeDelimitedField(e.note, delimiter),
      ].join(delimiter),
    );
  }
  return lines.join("\n") + "\n";
}
