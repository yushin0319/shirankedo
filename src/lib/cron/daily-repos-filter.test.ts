import { describe, expect, it } from "vitest";
import { isBlockedRepo } from "./daily-repos-filter";

describe("isBlockedRepo (daily-repos で取り込まないリポ)", () => {
  it("dsh-purge (DeepSeek Harness の脱獄プラグイン) は写しも含めて弾く", () => {
    expect(isBlockedRepo("kingcharleslzy-ai/dsh-purge")).toBe(true);
    expect(isBlockedRepo("mmparko/dsh-purge")).toBe(true);
    expect(isBlockedRepo("CallMeGuLab/dsh-purge-safe")).toBe(true);
  });

  it("同じ dsh 向けでも別物のプラグインは弾かない", () => {
    expect(isBlockedRepo("Ebony-Vinyl/dsh-our-free-model")).toBe(false);
  });

  it("学習資料・まとめ系は大文字小文字によらず弾く", () => {
    expect(isBlockedRepo("sindresorhus/awesome")).toBe(true);
    expect(isBlockedRepo("freeCodeCamp/freeCodeCamp")).toBe(true);
  });

  it("ふつうのリポは弾かない", () => {
    expect(isBlockedRepo("facebook/react")).toBe(false);
  });
});
