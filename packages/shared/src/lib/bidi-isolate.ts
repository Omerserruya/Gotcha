/**
 * LTR number runs in an RTL plain-text message (2026-12-15, Omer: "א׳-ה׳ 09:30-22:00, שישי 09:00-15:00" scrambled on
 * WhatsApp). WhatsApp, Instagram and Messenger take plain text only, so the message carries its own bidi marks: each
 * run of numbers joined by a range, time or date separator ("09:30-22:00", "15.12", "299-399", "050-1234567") is
 * wrapped in an LTR isolate, LRI U+2066 ... PDI U+2069, and only when the message is RTL. A run already marked is
 * left as it is.
 *
 * mode "lrm": the fallback for a client that shows isolates as boxes: LRM U+200E on both sides of the run.
 * mode "off": the text as it is.
 */
export type BidiMode = "isolate" | "lrm" | "off";

const LRI = "\u2066";
const PDI = "\u2069";
const LRM = "\u200E";

/** The message reads right to left: its first strong letter is Hebrew or Arabic. */
export function isRtlText(text: string): boolean {
  const m = String(text ?? "").match(/[A-Za-zÀ-ɏ֐-׿؀-ۿ]/);
  return !!m && /[֐-׿؀-ۿ]/.test(m[0]);
}

// Two numbers or more joined by "-", "–", ":", "/", "." (a range, a time, a date, a phone), spaces allowed around a
// dash ("10 - 12"). Never inside a word or a link: not after a letter, "/", "." or a digit and a dash; a Hebrew
// prefix and a dash before it are fine ("ב-15.12", "ל-050-1234567").
const RUN = /(?<![\p{L}\p{N}/.:_#@=&?%])(?<!\d[-–—])\d+(?:(?:\s?[-–—]\s?|[:/.])\d+)+(?![\p{L}\p{N}]|[/.:]\d)/gu;

export function isolateLtrRuns(text: string, mode: BidiMode = "isolate"): string {
  const t = String(text ?? "");
  if (mode === "off" || !t || !isRtlText(t)) return t;
  // Links keep their exact bytes.
  const parts = t.split(/(https?:\/\/\S+|www\.\S+)/i);
  return parts.map((p, i) => (i % 2 ? p : p.replace(RUN, (run, at: number, whole: string) => {
    if (whole[at - 1] === LRI || whole[at - 1] === LRM) return run;
    return mode === "lrm" ? `${LRM}${run}${LRM}` : `${LRI}${run}${PDI}`;
  }))).join("");
}

/** The mode for outbound plain text: BIDI_MARKS=isolate (default) | lrm | off. */
export function bidiMode(env: NodeJS.ProcessEnv = process.env): BidiMode {
  const v = String(env.BIDI_MARKS ?? "").trim().toLowerCase();
  return v === "lrm" || v === "off" ? v : "isolate";
}

/** The plain-text channels the marks are for. */
export const BIDI_CHANNELS = new Set(["WHATSAPP", "INSTAGRAM", "MESSENGER", "FACEBOOK"]);
