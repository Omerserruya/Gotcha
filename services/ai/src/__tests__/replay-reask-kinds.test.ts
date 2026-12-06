/** The replay's re-ask reasons by kind (2026-11-28: only the final draft's reasons were printed). */
import { describe, it, expect } from "vitest";
import { reasonBucket, firstDraftReasons, tallyBuckets, bucketTable, type BucketTally } from "../scripts/replay-reask-kinds";

describe("★ re-ask kinds", () => {
  it("each reason to its kind; anything else is other", () => {
    expect(reasonBucket("counts the store's products from one search (\"יש שני\")")).toBe("count");
    expect(reasonBucket("names a product with words its data does not have (\"לבן\")")).toBe("invented-name");
    expect(reasonBucket("the reply is far longer than this business writes (its people usually write about 5 words)")).toBe("length");
    expect(reasonBucket("style: gendered address (\"את\")")).toBe("gendered");
    expect(reasonBucket("something new")).toBe("other");
  });
  it("the first draft's reasons, and a kind fixed by the re-ask or still there", () => {
    const fixed = { claimsDrafts: [{ reasons: ["style: gendered address (\"x\")"] }], claims: { reasons: [] } };
    const still = { claimsDrafts: [{ reasons: ["the reply is far longer than this business writes (about 5)"] }], claims: { reasons: ["the reply is far longer than this business writes (about 5)"] }, styleOnlySent: "template" };
    const once = { claims: { reasons: ["counts the store's products from one search (x)"] } };
    expect(firstDraftReasons(fixed)).toEqual(["style: gendered address (\"x\")"]);
    expect(firstDraftReasons(once)).toHaveLength(1);
    const t: BucketTally = {};
    for (const tr of [fixed, still, once, {}]) tallyBuckets(t, tr);
    expect(t).toEqual({ gendered: { first: 1, fixed: 1, still: 0, sent: 0 }, length: { first: 1, fixed: 0, still: 1, sent: 1 }, count: { first: 1, fixed: 0, still: 1, sent: 0 } });
    expect(bucketTable(t).join("\n")).toContain("| length | 1 | 0 | 1 | 1 |");
  });
});

describe("★ the first draft kept on every re-ask (26 of 35 re-asks had no reason left)", () => {
  it("firstDraft is read first; the claim check's reasons have kinds", () => {
    const tr = { firstDraft: { reasons: ["the reply states a price it did not declare as a claim with its source"] }, claims: { reasons: [] }, reasked: true };
    expect(firstDraftReasons(tr)).toHaveLength(1);
    expect(reasonBucket(tr.firstDraft.reasons[0])).toBe("undeclared");
    expect(reasonBucket("the price \"₪905\" names no source this turn has (sourceId x)")).toBe("no-source");
    expect(reasonBucket("the price 29 is not in P1")).toBe("not-in-source");
    const t: BucketTally = {};
    tallyBuckets(t, tr);
    expect(t.undeclared).toEqual({ first: 1, fixed: 1, still: 0, sent: 0 });
  });
});
