/**
 * Links as the model should see them (2026-11-28, prod replays, chanivainberger: a Hebrew permalink is six characters
 * an escape per letter; cut by a block's limit or a knowledge chunk's end, the model copied a link cut mid-escape,
 * "%d7%9", and the claim failed). One reading for every text that reaches the model: product data, knowledge,
 * the knowledge tool's results and the conversation's history.
 *
 *   - every percent-encoded link is decoded (its letters, not escape runs; a run that is not whole UTF-8 stays)
 *   - a link that ends inside an escape or a letter's bytes is a cut link: it is taken out, never shown to copy
 *   - a block is never cut inside a link: the cut goes before the link
 *
 * Outbound, engine.ts encodedLinks puts the escapes back so every channel opens it.
 */
const LINK = /https?:\/\/[^\s<>"'`]+/giu;
const TAIL = /[.,!?;:…»"'*_~)\]]+$/u;

/** One link, decoded where it decodes; null when it was cut mid-escape (unusable). */
export function decodedLink(raw: string): string | null {
  const t = String(raw ?? "");
  if (/%[0-9a-f]?$/iu.test(t)) return null;
  let d: string;
  try { d = decodeURI(t); } catch {
    d = t.replace(/(?:%[0-9a-f]{2})+/giu, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
  }
  // What is left encoded at its end is a letter's bytes cut short.
  if (/%[0-9a-f]{2}$/iu.test(d) && /%[c-f][0-9a-f]$/iu.test(d)) return null;
  return d;
}

/** The text with its links decoded and its cut links taken out. */
export function readableLinks(text: string): string {
  return String(text ?? "").replace(LINK, (u) => {
    const tail = TAIL.exec(u)?.[0] ?? "";
    const core = tail ? u.slice(0, -tail.length) : u;
    const d = decodedLink(core);
    return d === null ? tail : d + tail;
  });
}

/** The text cut to at most `max` characters, never inside a link (the cut goes before it). */
export function cutOutsideLinks(text: string, max: number): string {
  const t = String(text ?? "");
  if (t.length <= max) return t;
  let cut = max;
  for (const m of t.matchAll(LINK)) {
    const a = m.index ?? 0, b = a + m[0].length;
    if (a < max && b > max) { cut = a; break; }
  }
  return t.slice(0, cut).replace(/\s+$/u, "");
}
