import { describe, expect, it } from "vitest";
import { buildRouteUrl, parseRoute } from "../lib/router";

describe("router", () => {
  it("parses and builds library routes", () => {
    expect(parseRoute("/", "")).toEqual({
      kind: "library",
      scope: "mine",
      q: "",
      tag: "",
      fav: false,
    });
    expect(buildRouteUrl({ kind: "library", scope: "mine", q: "", tag: "", fav: false })).toBe("/");

    const filtered = parseRoute("/", "?scope=lab&q=ftd&tag=ml&fav=true");
    expect(filtered).toEqual({
      kind: "library",
      scope: "lab",
      q: "ftd",
      tag: "ml",
      fav: true,
    });
    expect(buildRouteUrl(filtered)).toBe("/?scope=lab&q=ftd&tag=ml&fav=true");
  });

  it("parses and builds glossary routes", () => {
    const route = parseRoute("/glossaries", "?id=abc");
    expect(route).toEqual({ kind: "glossaries", glossaryId: "abc" });
    expect(buildRouteUrl(route)).toBe("/glossaries?id=abc");
    expect(buildRouteUrl({ kind: "glossaries", glossaryId: null })).toBe("/glossaries");
  });

  it("parses and builds paper routes", () => {
    const route = parseRoute("/papers/uuid-1", "");
    expect(route).toEqual({ kind: "paper", paperId: "uuid-1" });
    expect(buildRouteUrl(route)).toBe("/papers/uuid-1");
  });
});
