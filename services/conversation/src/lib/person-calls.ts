/**
 * A person's calls (2026-12-14). A call is a VOICE conversation keyed by the caller's number ("+9725..."), and no
 * VOICE contact is ever created for it: on prod no call was linked to any contact, so no call reached a customer card
 * (its timeline, its conversations, its after-call actions). The person's own phones find them: a contact's phone
 * column, or the id of a channel whose id is a phone (WhatsApp, SMS; "9725..." with no "+").
 *
 * Deep-imports the shared phone helper (no barrel), like ai-activity-labels.
 */
import { normalizePhone } from "@chatcenter/shared/src/lib/phone";

const PHONE_ID_CHANNELS = new Set(["WHATSAPP", "SMS", "VOICE"]);

/** The forms a call's customerExternalId can take for one phone: E.164 with and without "+". Empty when not a phone. */
export function callNumberForms(raw: string | null | undefined): string[] {
  const s = String(raw ?? "").trim();
  if (!s) return [];
  const digits = s.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return [];
  // "+..." is E.164 as stored (calls arrive so; kept even where the number plan does not know it), a bare international
  // id (WhatsApp's "9725...") gets its "+", and a local "05..." is read by the default country.
  const e164 = /^\+/.test(s) ? `+${digits}` : /^0/.test(digits) ? normalizePhone(s) : `+${digits}`;
  if (!/^\+\d{7,15}$/.test(e164)) return [];
  return [e164, e164.slice(1)];
}

/** VOICE conversation clauses for these contacts' phones (one clause, deduped), or none. */
export function personCallClauses(contacts: Array<{ channel?: unknown; externalId?: unknown; phone?: unknown }>): any[] {
  const forms = new Set<string>();
  for (const c of contacts ?? []) {
    for (const f of callNumberForms(typeof c?.phone === "string" ? c.phone : null)) forms.add(f);
    if (PHONE_ID_CHANNELS.has(String(c?.channel ?? "")) && typeof c?.externalId === "string") {
      for (const f of callNumberForms(c.externalId)) forms.add(f);
    }
  }
  return forms.size ? [{ channel: "VOICE", customerExternalId: { in: [...forms].sort() } }] : [];
}
