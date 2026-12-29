import { useMemo } from "react";
import katex from "katex";
import { splitMathSegments, splitWithMentions } from "../lib/reader-helpers";
import type { AssetMention } from "@en-paper2jp/schema";

interface MathTextProps {
  text: string;
  mentions?: AssetMention[];
  onOpenAsset?: (assetId: string) => void;
}

export function FormulaBlock({ latex }: { latex: string }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(latex, {
        displayMode: true,
        throwOnError: false,
        strict: "ignore",
        trust: false,
        maxSize: 10,
        maxExpand: 1000,
      });
    } catch {
      return "";
    }
  }, [latex]);

  if (!html) {
    return <code>{latex}</code>;
  }
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}

function InlineMath({ latex, display }: { latex: string; display: boolean }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(latex, {
        displayMode: display,
        throwOnError: false,
        strict: "ignore",
        trust: false,
        maxSize: 10,
        maxExpand: 1000,
      });
    } catch {
      return "";
    }
  }, [latex, display]);

  if (!html) {
    return <code>{latex}</code>;
  }
  return (
    <span
      className={display ? "math-display" : "math-inline"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function MathText({ text, mentions, onOpenAsset }: MathTextProps) {
  if (!mentions || mentions.length === 0) {
    return (
      <>
        {splitMathSegments(text).map((seg, i) =>
          seg.type === "text" ? (
            <span key={i}>{seg.value}</span>
          ) : (
            <InlineMath key={i} latex={seg.value} display={seg.type === "display-math"} />
          ),
        )}
      </>
    );
  }

  return (
    <>
      {splitWithMentions(text, mentions).map((chunk, idx) => {
        if (chunk.kind === "mention" && chunk.mention) {
          const assetId = chunk.mention.asset_id;
          return (
            <button
              key={`m-${idx}`}
              type="button"
              className="cite-chip"
              onClick={() => onOpenAsset?.(assetId)}
              aria-label={`${chunk.mention.label} を表示`}
            >
              {chunk.text}
            </button>
          );
        }
        return (
          <span key={`t-${idx}`}>
            {splitMathSegments(chunk.text).map((seg, j) =>
              seg.type === "text" ? (
                <span key={j}>{seg.value}</span>
              ) : (
                <InlineMath
                  key={j}
                  latex={seg.value}
                  display={seg.type === "display-math"}
                />
              ),
            )}
          </span>
        );
      })}
    </>
  );
}
