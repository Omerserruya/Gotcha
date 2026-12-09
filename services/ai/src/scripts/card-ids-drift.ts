/**
 * Card-ids drift compare (2026-12-09, Omer: structured product ids, shadow first). Reads the .turns.json rows two or
 * three replay-v2 --engine v3 runs wrote over the SAME --turns:
 *
 *   npx tsx src/scripts/card-ids-drift.ts <off.turns.json> <on.turns.json> [<off2.turns.json>]
 *
 * off = V3_CARD_IDS=off (prompt v3.14 noids, the respond tool without products), on = the default. A second off run
 * is the noise floor: the model's own run-to-run change, so the drift the ids field adds is (off vs on) minus (off vs
 * off2). Per pair: handoff flips, answered changes, card-set changes, the mean reply length change. For the on run,
 * the ids agreement. No customer text is read or printed.
 */
import * as fs from "fs";
import { cardIdsTally, type TurnRow } from "./replay-v2";

export function drift(a: TurnRow[], b: TurnRow[]) {
  const byId = new Map(b.map((r) => [r.id, r] as const));
  const pairs = a.map((x) => [x, byId.get(x.id)] as const).filter((p): p is readonly [TurnRow, TurnRow] => !!p[1]);
  const n = (f: (x: TurnRow, y: TurnRow) => boolean) => pairs.filter(([x, y]) => f(x, y)).length;
  const words = pairs.map(([x, y]) => y.replyWords - x.replyWords);
  return {
    turns: pairs.length,
    handoffFlips: n((x, y) => x.handoff !== y.handoff),
    toHandoff: n((x, y) => !x.handoff && y.handoff),
    answeredChanged: n((x, y) => x.answered !== y.answered),
    cardsChanged: n((x, y) => x.cards.join(",") !== y.cards.join(",")),
    meanWordsDelta: words.length ? Math.round((words.reduce((s, v) => s + v, 0) / words.length) * 10) / 10 : 0,
  };
}

if (require.main === module) {
  const [offP, onP, off2P] = process.argv.slice(2);
  if (!offP || !onP) { console.error("usage: card-ids-drift.ts <off.turns.json> <on.turns.json> [<off2.turns.json>]"); process.exit(2); }
  const read = (p: string) => JSON.parse(fs.readFileSync(p, "utf8")) as TurnRow[];
  const off = read(offP), on = read(onP);
  if (off.some((r) => r.cardIdsOn) || on.some((r) => r.cardIdsOn === false)) console.warn("[drift] warning: the off file has ids-on turns or the on file ids-off turns: check the runs' V3_CARD_IDS");
  console.log(`[drift] off vs on: ${JSON.stringify(drift(off, on))}`);
  if (off2P) console.log(`[drift] off vs off2 (noise floor): ${JSON.stringify(drift(off, read(off2P)))}`);
  console.log(`[drift] ids agreement (on): ${JSON.stringify(cardIdsTally(on))}`);
  // Importing replay-v2 opens its database and Redis clients; this script reads files only, so it ends here.
  process.exit(0);
}
