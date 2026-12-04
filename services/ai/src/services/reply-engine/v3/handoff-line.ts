/**
 * The hand-over line the engine writes itself (2026-12-04, Supervisor, dev c4dfb820 turn 5: the agent has its own
 * escalationMessage, "אני מעבירה את השיחה לנציגה מהסטודיו, שתמשיך מכאן.", and the customer got the platform default).
 * The agent's own line when it is set and written in the conversation's language, else the platform's.
 */
export function agentHandoffLine(escalationMessage: unknown, locale: "he" | "en", platform: Record<"he" | "en", string>): string {
  const own = typeof escalationMessage === "string" ? escalationMessage.replace(/\s+/g, " ").trim() : "";
  if (own.length < 4 || own.length > 300) return platform[locale];
  const hebrew = /[֐-׿]/u.test(own);
  if ((locale === "he") !== hebrew) return platform[locale];
  return own;
}
