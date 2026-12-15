import { describe, it, expect } from "vitest";
import { idShadow } from "../services/reply-engine/v3/cards";
import { V3_RESPOND_TOOL, V3_PROMPT_VERSION, buildV3Prefix } from "../services/reply-engine/v3/prompt";

const pool = [
  { ref: "11", title: "Second Skin חזיית משולשים" },
  { ref: "12", title: "Second Skin גופייה כתפיות מתכווננות" },
  { ref: "13", title: "Oasis חזיית משולשים" },
];

describe("structured product ids, shadow (2026-12-09)", () => {
  it("the respond tool has products [{id, why?}] and the version moved", () => {
    const p: any = (V3_RESPOND_TOOL.function.parameters.properties as any).products;
    expect(p.type).toBe("array");
    expect(p.items.required).toEqual(["id"]);
    expect(Object.keys(p.items.properties)).toEqual(["id", "why", "options"]);
    expect((V3_RESPOND_TOOL.function.parameters.required as readonly string[]).includes("products")).toBe(false);
    expect(V3_PROMPT_VERSION).toBe("reply-engine-v3.16");
  });
  it("agreement: the same set as the text pick", () => {
    const s = idShadow([{ id: "12" }, { id: "11" }], pool, ["11", "12"], "גופיית Second Skin או חזיית Second Skin")!;
    expect(s).toMatchObject({ given: 2, valid: ["12", "11"], unknown: [], agree: true, onlyIds: [], onlyText: [], unmentioned: [] });
  });
  it("an id outside the pool is unknown, never valid", () => {
    const s = idShadow([{ id: "999" }, { id: "11" }], pool, ["11"], "חזיית Second Skin")!;
    expect(s.valid).toEqual(["11"]);
    expect(s.unknown).toEqual(["999"]);
    expect(s.agree).toBe(true);
  });
  it("disagreement both ways, and an id the text never mentions", () => {
    const s = idShadow([{ id: "13" }], pool, ["11"], "ממליצה על חזיית Second Skin")!;
    expect(s.onlyIds).toEqual(["13"]);
    expect(s.onlyText).toEqual(["11"]);
    expect(s.agree).toBe(false);
    const u = idShadow([{ id: "12" }], pool, [], "יש לנו טייץ מעולה")!;
    expect(u.unmentioned).toEqual(["12"]);
  });
  it("no field (old prompt) is null; [] is a real empty answer; duplicates once", () => {
    expect(idShadow(undefined, pool, ["11"], "x")).toBeNull();
    expect(idShadow([], pool, [], "x")).toMatchObject({ given: 0, agree: true });
    expect(idShadow([{ id: "11" }, { id: "11" }, "12"], pool, ["11", "12"], "Second Skin")!.valid).toEqual(["11", "12"]);
  });
});

describe("V3_CARD_IDS=off (the drift replay's A side)", () => {
  it("drops the field and its rule, marks the prompt noids", async () => {
    const { v3RespondTool, cardIdsOn } = await import("../services/reply-engine/v3/prompt");
    const prev = process.env.V3_CARD_IDS;
    try {
      process.env.V3_CARD_IDS = "off";
      expect(cardIdsOn()).toBe(false);
      expect("products" in (v3RespondTool().function.parameters.properties as any)).toBe(false);
      expect("reply" in (v3RespondTool().function.parameters.properties as any)).toBe(true);
      delete process.env.V3_CARD_IDS;
      expect("products" in (v3RespondTool().function.parameters.properties as any)).toBe(true);
    } finally { if (prev === undefined) delete process.env.V3_CARD_IDS; else process.env.V3_CARD_IDS = prev; }
  });
});

describe("drift compare + tally", () => {
  it("counts flips, answered and card changes; the tally reads the shadow", async () => {
    const { drift } = await import("../scripts/card-ids-drift");
    const { cardIdsTally } = await import("../scripts/replay-v2");
    const row = (id: string, o: any = {}) => ({ id, outcome: "sent", handoff: false, answered: "yes", cards: [], replyWords: 10, cardIdsOn: true, cardIds: null, cardsUnderNone: 0, ...o });
    const a = [row("1"), row("2"), row("3", { cards: ["11"] })];
    const b = [row("1", { handoff: true }), row("2", { answered: "partly", replyWords: 14 }), row("3", { cards: ["12"] }), row("9")];
    expect(drift(a as any, b as any)).toEqual({ turns: 3, handoffFlips: 1, toHandoff: 1, answeredChanged: 1, cardsChanged: 1, meanWordsDelta: 1.3 });
    const on = [row("1", { cardIds: { valid: ["11"], agree: true, onlyIds: [], onlyText: [], unknown: [], unmentioned: [] } }), row("2", { cardIds: { valid: [], agree: false, onlyIds: [], onlyText: ["12"], unknown: ["x"], unmentioned: [] }, cardsUnderNone: 1 }), row("3")];
    expect(cardIdsTally(on as any)).toMatchObject({ turns: 2, agree: 1, onlyText: 1, unknown: 1, textSaysNone: 1, noField: 1 });
  });
});

describe("★ dev v6a 2026-12-09: a reply that says nothing was found (cards under it get flagged)", () => {
  it("the v6a text and its kin read as none-found; a plain recommendation does not", async () => {
    const { saysNoneFound } = await import("../services/reply-engine/v3/engine");
    expect(saysNoneFound("יתאים טופ או חזיית ספורט מאותו בד, אבל כרגע לא מופיע בחיפוש פריט משלים של Second Skin")).toBe(true);
    expect(saysNoneFound("לא מצאתי כרגע פריט משלים")).toBe(true);
    expect(saysNoneFound("I couldn't find a matching top")).toBe(true);
    expect(saysNoneFound("ממליצה על חזיית Second Skin, רכה ועדינה.")).toBe(false);
  });
});

describe("★ the model's keys resolve to store ids (card-ids replay 2026-12-09: 20/20 unknown turns were PRODUCT_n)", () => {
  it("PRODUCT_n maps to the turn envelope's nth candidate; then the shadow agrees", async () => {
    const { resolveProductRef } = await import("../services/product-search.service");
    const { idShadow } = await import("../services/reply-engine/v3/cards");
    const env: any = { candidates: [{ productId: "101" }, { productId: "202" }] };
    const ids = ["PRODUCT_2", "PRODUCT_1", "PRODUCT_9"].map((k) => resolveProductRef(env, k));
    expect(ids).toEqual(["202", "101", "PRODUCT_9"]);
    const pool = [{ ref: "101", title: "Alpha Mat" }, { ref: "202", title: "Beta Mat" }] as any;
    const sh = idShadow(ids.slice(0, 2), pool, ["202", "101"], "Alpha and Beta")!;
    expect(sh.unknown).toEqual([]);
    expect(sh.agree).toBe(true);
  });
});
