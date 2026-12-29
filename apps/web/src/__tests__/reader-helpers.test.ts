import { describe, expect, it } from "vitest";
import type { DocumentAsset } from "@en-paper2jp/schema";
import {
  buildAssetPlacementMap,
  splitMathSegments,
  splitWithMentions,
} from "../lib/reader-helpers";

describe("reader-helpers", () => {
  it("splits inline and display math safely", () => {
    const segs = splitMathSegments("Value $x^2$ and $$y = ax + b$$ end.");
    expect(segs).toEqual([
      { type: "text", value: "Value " },
      { type: "inline-math", value: "x^2" },
      { type: "text", value: " and " },
      { type: "display-math", value: "y = ax + b" },
      { type: "text", value: " end." },
    ]);
  });

  it("splits citation mentions without overlap", () => {
    const text = "See Fig. 1 and Table 2.";
    const chunks = splitWithMentions(text, [
      { asset_id: "fig_1", label: "Fig. 1", start: 4, end: 10 },
      { asset_id: "tab_2", label: "Table 2", start: 15, end: 22 },
    ]);
    expect(chunks.filter((c) => c.kind === "mention")).toHaveLength(2);
    expect(chunks[1]?.text).toBe("Fig. 1");
    expect(chunks[3]?.text).toBe("Table 2");
  });

  it("places assets below first mention in anchored mode and original slot otherwise", () => {
    const assets: DocumentAsset[] = [
      {
        id: "fig_1",
        kind: "figure",
        label: "Fig. 1",
        canonical_key: "figure:1",
        original_after_block_id: "b_5",
        first_mention_block_id: "b_2",
        page: 2,
        caption_en: "Caption",
        caption_ja: "キャプション",
        image_path: "fig_1.png",
        table_headers_en: [],
        table_headers_ja: [],
        table_rows_en: [],
        table_rows_ja: [],
      },
    ];
    const anchored = buildAssetPlacementMap(assets, "anchored");
    expect(anchored.afterBlock.get("b_2")?.[0]?.id).toBe("fig_1");
    expect(anchored.afterBlock.get("b_5")).toBeUndefined();

    const original = buildAssetPlacementMap(assets, "original");
    expect(original.afterBlock.get("b_5")?.[0]?.id).toBe("fig_1");
    expect(original.afterBlock.get("b_2")).toBeUndefined();

    // When b_5 is a reference block omitted from body blocks, asset must go to trailing.
    const originalFiltered = buildAssetPlacementMap(assets, "original", new Set(["b_1", "b_2"]));
    expect(originalFiltered.afterBlock.size).toBe(0);
    expect(originalFiltered.trailing.map((a) => a.id)).toEqual(["fig_1"]);
  });
});
