import { useState } from "react";
import type { DocumentAsset } from "@en-paper2jp/schema";
import { MathText } from "./MathText";
import { TableBlock } from "./TableBlock";

interface FigureCardProps {
  paperId: string;
  asset: DocumentAsset;
  langMode: "both" | "en" | "ja";
  originHint: string;
  onInspect: (asset: DocumentAsset) => void;
}

export function FigureCard({
  paperId,
  asset,
  langMode,
  originHint,
  onInspect,
}: FigureCardProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const imageUrl = asset.image_path
    ? `/api/papers/${paperId}/assets/${encodeURIComponent(asset.image_path)}`
    : null;

  return (
    <figure className="asset-card" id={`asset-${asset.id}`}>
      <div className="asset-card-head">
        <span className="asset-kind-pill">
          {asset.kind === "figure" ? "FIGURE" : "TABLE"}
        </span>
        <strong>{asset.label}</strong>
        <span style={{ color: "var(--ink-faint)" }}>p.{asset.page}</span>
        <span className="asset-origin-note">{originHint}</span>
      </div>

      {asset.kind === "figure" ? (
        imageUrl && !imgFailed ? (
          <div className="figure-img-wrap">
            <button
              type="button"
              className="figure-zoom-btn"
              onClick={() => onInspect(asset)}
              aria-label={`${asset.label} を拡大表示`}
            >
              <img
                src={imageUrl}
                alt={asset.label}
                loading="lazy"
                onError={() => setImgFailed(true)}
              />
            </button>
          </div>
        ) : (
          <div className="empty-state" style={{ padding: "1.25rem" }}>
            {imgFailed
              ? `画像を読み込めませんでした（${asset.label}）`
              : `画像アセットがありません（${asset.label}）`}
          </div>
        )
      ) : (
        <TableBlock asset={asset} langMode={langMode} />
      )}

      <figcaption className="asset-caption-grid">
        {langMode !== "ja" && (
          <div style={{ fontFamily: "var(--font-serif)" }}>
            <MathText text={asset.caption_en} />
          </div>
        )}
        {langMode !== "en" && (
          <div>
            <MathText text={asset.caption_ja || asset.caption_en} />
          </div>
        )}
      </figcaption>
    </figure>
  );
}
