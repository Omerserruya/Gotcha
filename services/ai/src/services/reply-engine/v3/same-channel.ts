/**
 * Never send the customer to the channel they are already writing on (2026-12-08, prod audit cmxeo3gi: on WhatsApp the
 * reply said "you can send the team a WhatsApp"). The prefix names the channel; this finds a sentence that still does
 * it, so the check re-asks once and, after that, the sentence goes (a style failure quotes it).
 */
const L = "(?<![\\p{L}])";
const R = "(?![\\p{L}])";
const CHANNEL_WORDS: Record<string, RegExp> = {
  WHATSAPP: new RegExp(`${L}[בלו]{0,2}(?:וו?אטס?אפ|ווטסאפ|וואצאפ|ווצאפ|whats\\s?app)${R}|wa\\.me/`, "iu"),
  INSTAGRAM: new RegExp(`${L}[בלו]{0,2}(?:אינסטגרם|אינסטה|instagram)${R}`, "iu"),
  MESSENGER: new RegExp(`${L}[בלו]{0,2}(?:מסנג'?ר|מסנג׳ר|messenger)${R}`, "iu"),
  EMAIL: new RegExp(`${L}[בלו]{0,2}(?:מייל|אימייל|דוא"ל|דוא״ל|e-?mail)${R}`, "iu"),
  WEBCHAT: new RegExp(`${L}[בלו]{0,2}(?:צ'?אט|צ׳אט)\\s+(?:ש?ב?ה?אתר|של\\s+האתר)|live\\s+chat|(?:website|site)\\s+chat`, "iu"),
};
CHANNEL_WORDS.GMAIL = CHANNEL_WORDS.EMAIL;
CHANNEL_WORDS.OUTLOOK = CHANNEL_WORDS.EMAIL;
CHANNEL_WORDS.SHOPIFY_LIVE_CHAT = CHANNEL_WORDS.WEBCHAT;

/** A verb that sends the customer somewhere to write or reach someone. */
const REDIRECT = new RegExp(`${L}(?:[ול]?(?:לשלוח|תשלח|תשלחי|תשלחו|שלח|שלחי|שלחו|לכתוב|תכתוב|תכתבי|תכתבו|כתוב|כתבי|כתבו|לפנות|תפנה|תפני|תפנו|פנה|פני|פנו|ליצור\\s+קשר|ליצירת\\s+קשר|צור\\s+קשר|צרי\\s+קשר|צרו\\s+קשר|לדבר|להשאיר\\s+הודעה|דרך)|send|message|text|write|contact|reach|via)${R}|wa\\.me/`, "iu");

/** The first sentence of the reply that sends the customer to the channel this conversation is on, else null. */
export function sameChannelRedirect(reply: string, channel: unknown): string | null {
  const words = CHANNEL_WORDS[String(channel ?? "").toUpperCase()];
  if (!words) return null;
  const pieces = (String(reply ?? "").match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
  return pieces.find((s) => words.test(s) && REDIRECT.test(s)) ?? null;
}

/** The channel's name for the check's reason (English, the model reads it). */
export function channelName(channel: unknown): string {
  const c = String(channel ?? "").toUpperCase();
  return c === "WEBCHAT" || c === "SHOPIFY_LIVE_CHAT" ? "the website chat" : c === "GMAIL" || c === "OUTLOOK" || c === "EMAIL" ? "email" : c.charAt(0) + c.slice(1).toLowerCase();
}

/**
 * The owner's rules that send the customer to the channel they are already writing on (2026-12-08, dev 3x of
 * 8f259708e: "for shipping abroad, write to us in the website chat", asked in the website chat, was answered with an
 * invented "yes" and once with "our rule sends these questions to the chat"). Here the rule means: continue here.
 */
export function rulesSendingHere(rules: string[], channel: unknown): string[] {
  return rules.filter((r) => typeof r === "string" && !!sameChannelRedirect(r, channel));
}

export function sameChannelRuleNote(rules: string[], channel: unknown): string | undefined {
  if (!rules.length) return undefined;
  const ch = channelName(channel);
  return `## A rule that sends the customer where they already are\nThese rules of the business send the customer to ${ch}, and this conversation is already on ${ch}:\n${rules.map((r) => `- "${r.replace(/"/g, "'")}"`).join("\n")}\nFor this customer such a rule means "continue here". When they ask about its subject: answer only from the sources; when no source answers it, set handoff (missing_fact) so a person continues here. Never answer yes or no that no source states, never tell them to write here or elsewhere, and never mention a rule, a policy or how questions are routed.`;
}

/** The reply talks to the customer about the business's rules ("our rule sends...", "לפי הכלל"). */
const RULE_TALK = /(?<![\p{L}])(?:ה(?:כלל|כללים|נוהל|נהלים)\s+(?:שלנו|של\s+העסק|מפנה|מפנים|קובע|אומר)|לפי\s+ה(?:כלל|כללים|נוהל|נהלים)|our\s+(?:rule|rules)|the\s+(?:business'?s?\s+)?rules?\s+(?:says?|sends?|is|are)|according\s+to\s+(?:our|the)\s+rules?)(?![\p{L}])/iu;
export function talksAboutRules(reply: string): string | null {
  const pieces = (String(reply ?? "").match(/[^.!?\n]+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
  return pieces.find((s) => RULE_TALK.test(s)) ?? null;
}

/** A reply that opens with a bare yes or no ("כן, ...", "No, ..."). */
export const OPENS_YES_NO = /^\s*(?:כן|לא|yes|no)(?![\p{L}])/iu;
