import type { DocumentAsset } from "@en-paper2jp/schema";
import { MathText } from "./MathText";

interface TableBlockProps {
  asset: DocumentAsset;
  langMode: "both" | "en" | "ja";
}

export function TableBlock({ asset, langMode }: TableBlockProps) {
  const maxCols = Math.max(
    asset.table_headers_en.length,
    asset.table_headers_ja.length,
    ...asset.table_rows_en.map((r) => r.length),
    ...asset.table_rows_ja.map((r) => r.length),
    0,
  );

  if (maxCols === 0) {
    return <p className="page-subtitle">表データは抽出されませんでした。</p>;
  }

  const rowCount = Math.max(asset.table_rows_en.length, asset.table_rows_ja.length);

  return (
    <div className="paper-table-wrap">
      <table className="paper-table">
        {(asset.table_headers_en.length > 0 || asset.table_headers_ja.length > 0) && (
          <thead>
            <tr>
              {Array.from({ length: maxCols }).map((_, c) => {
                const en = asset.table_headers_en[c] ?? "";
                const ja = asset.table_headers_ja[c] ?? "";
                return (
                  <th key={c} scope="col">
                    {langMode !== "ja" && (
                      <div>
                        <MathText text={en} />
                      </div>
                    )}
                    {langMode !== "en" && (langMode === "ja" || (ja && ja !== en)) && (
                      <div className={langMode === "both" ? "table-cell-ja" : ""}>
                        <MathText text={ja || en} />
                      </div>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
        )}
        <tbody>
          {Array.from({ length: rowCount }).map((_, r) => {
            const rowEn = asset.table_rows_en[r] ?? [];
            const rowJa = asset.table_rows_ja[r] ?? [];
            return (
              <tr key={r}>
                {Array.from({ length: maxCols }).map((__, c) => {
                  const en = rowEn[c] ?? "";
                  const ja = rowJa[c] ?? "";
                  return (
                    <td key={c}>
                      {langMode !== "ja" && (
                        <div>
                          <MathText text={en} />
                        </div>
                      )}
                      {langMode !== "en" && (langMode === "ja" || (ja && ja !== en)) && (
                        <div className={langMode === "both" ? "table-cell-ja" : ""}>
                          <MathText text={ja || en} />
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
