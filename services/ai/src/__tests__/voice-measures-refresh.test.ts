/**
 * The measured lines of a stored voice, refreshed without a model call (2026-12-01, brand voice step 2).
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/voice-learn", () => ({ collectHumanVoice: vi.fn() }));
import { withMeasuredLines, planRefresh, applyRefresh } from "../scripts/voice-measures-refresh";
import { collectHumanVoice } from "../services/voice-learn";

const OLD = [
  "Warm and short.",
  "",
  "- Say hi.",
  "- Reply length: usually 12 words, rarely over 24.",
  "- Emoji this business actually uses: 🙂. Use only these.",
  "",
  "Examples of how this business writes (style only: never copy them, never take facts from them):",
  "- Opening: היי מותק",
].join("\n");

describe("★ the measured lines, swapped in place", () => {
  it("old measured lines out, new ones before the palette; guidance, palette and examples untouched", () => {
    const out = withMeasuredLines(OLD, ["- Reply length: usually 5 words, rarely over 10.", "- Emoji: in 12% of their replies.", null]);
    expect(out).toContain("- Say hi.\n- Reply length: usually 5 words, rarely over 10.\n- Emoji: in 12% of their replies.\n- Emoji this business actually uses: 🙂");
    expect(out).not.toContain("usually 12 words");
    expect(out).toContain("Examples of how this business writes");
  });
  it("an example line under the examples header that looks like a measured one is the business's words: kept", () => {
    const out = withMeasuredLines(OLD, ["- Reply length: usually 5 words, rarely over 10."]);
    expect(out).toContain("- Opening: היי מותק");
  });
});

describe("plan and apply", () => {
  const human = (n: number) => ({ stats: { messagesAnalyzed: n, medianWords: 5 }, pairs: [], replies: [...Array(3).fill({ body: "היי 🙂" }), ...Array(22).fill({ body: "כן" })] });
  const db = (voice: string | null, edited: Date | null = null) => {
    const row: any = { observedVoice: voice, observedVoiceEditedAt: edited };
    return { row, businessProfile: { findUnique: vi.fn(async () => row), update: vi.fn(async ({ data }: any) => { row.observedVoice = data.observedVoice; }) } };
  };
  it("a dry run writes nothing and shows before and after", async () => {
    (collectHumanVoice as any).mockResolvedValue(human(40));
    const d = db(OLD);
    const r = await planRefresh("t1", d);
    expect(r.status).toBe("changed");
    expect(r.lines!.after).toContain("- Emoji: in 12% of their replies.");
    expect(d.businessProfile.update).not.toHaveBeenCalled();
  });
  it("hand-edited, no voice, too little writing: never planned", async () => {
    (collectHumanVoice as any).mockResolvedValue(human(5));
    expect((await planRefresh("t1", db(OLD, new Date()))).status).toBe("edited_by_hand");
    expect((await planRefresh("t1", db(null))).status).toBe("no_voice");
    expect((await planRefresh("t1", db(OLD))).status).toBe("too_little_writing");
  });
  it("write only where the voice is still the dry run's; undo puts it back", async () => {
    (collectHumanVoice as any).mockResolvedValue(human(40));
    const d = db(OLD);
    const r = await planRefresh("t1", d);
    expect(await applyRefresh(r, "write", d)).toEqual({ written: true });
    expect(d.row.observedVoice).toBe(r.after);
    expect((await applyRefresh(r, "write", d)).written).toBe(false);
    expect(await applyRefresh(r, "undo", d)).toEqual({ written: true });
    expect(d.row.observedVoice).toBe(OLD);
    d.row.observedVoice = "someone changed it";
    expect(await applyRefresh(r, "write", d)).toEqual({ written: false, why: "the voice changed since the dry run" });
  });
});
