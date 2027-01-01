import { useEffect, useRef } from "react";
import type { DocumentAsset } from "@en-paper2jp/schema";
import { MathText } from "./MathText";
import { TableBlock } from "./TableBlock";

interface FigureModalProps {
  paperId: string;
  asset: DocumentAsset | null;
  langMode?: "both" | "en" | "ja";
  onClose: () => void;
}

export function FigureModal({
  paperId,
  asset,
  langMode = "both",
  onClose,
}: FigureModalProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!asset) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeBtnRef.current?.focus();

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      prevFocused?.focus?.();
    };
  }, [asset, onClose]);

  if (!asset) return null;

  const imageUrl = asset.image_path
    ? `/api/papers/${paperId}/assets/${encodeURIComponent(asset.image_path)}`
    : null;

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="figure-modal-title"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="modal-panel modal-panel-wide">
        <div className="modal-header">
          <div>
            <h2 id="figure-modal-title">
              {asset.label}{" "}
              <span style={{ fontWeight: 400, color: "var(--ink-faint)", fontSize: "0.9rem" }}>
                (p.{asset.page})
              </span>
            </h2>
          </div>
          <button ref={closeBtnRef} type="button" className="btn btn-sm" onClick={onClose}>
            閉じる
          </button>
        </div>

        {asset.kind === "figure" &&
          (imageUrl ? (
            <div className="figure-img-wrap" style={{ marginBottom: "1rem" }}>
              <img
                src={imageUrl}
                alt={asset.label}
                style={{ maxHeight: "65vh", cursor: "default" }}
              />
            </div>
          ) : (
            <div className="empty-state" style={{ padding: "1.5rem", marginBottom: "1rem" }}>
              画像アセットがありません（{asset.label}）
            </div>
          ))}

        {asset.kind === "table" && (
          <div style={{ marginBottom: "1rem" }}>
            <TableBlock asset={asset} langMode={langMode} />
          </div>
        )}

        <div className="asset-caption-grid">
          {langMode !== "ja" && (
            <div style={{ fontFamily: "var(--font-serif)", color: "var(--ink-secondary)" }}>
              <MathText text={asset.caption_en} />
            </div>
          )}
          {langMode !== "en" && (
            <div style={{ color: "var(--ink)" }}>
              <MathText text={asset.caption_ja || asset.caption_en} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
