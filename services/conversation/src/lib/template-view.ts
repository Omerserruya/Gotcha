/**
 * A WhatsApp template as a person reads it before sending: its text, header, footer, buttons, and the variables to
 * fill in with their samples. One map for the inbox's reply-templates and the compose's reach (2026-12-06): an agent
 * can't read /api/templates (ADMIN only), and must never send a template they were not shown.
 */
import { templatePlaceholders } from "@chatcenter/shared";

export interface TemplateView {
  id: string;
  name: string;
  language: string;
  category: string | null;
  body: string;
  headerType: string | null;
  headerContent: string | null;
  footer: string | null;
  buttons: unknown[];
  placeholders: Array<{ key: string; sample: string | null }>;
}

export function templateView(t: any): TemplateView {
  return {
    id: t.id,
    name: t.name,
    language: t.language,
    category: t.category ?? null,
    body: t.body ?? "",
    headerType: t.headerType ?? null,
    headerContent: t.headerType === "TEXT" ? t.headerContent ?? null : null,
    footer: t.footer ?? null,
    buttons: Array.isArray(t.buttons) ? t.buttons : [],
    // What the agent fills in, in order, with the sample the form can show.
    placeholders: templatePlaceholders(`${t.headerType === "TEXT" ? t.headerContent ?? "" : ""} ${t.body ?? ""}`).map((key: string) => ({
      key,
      sample: (Array.isArray(t.variables) ? (t.variables as any[]).find((v) => v?.key === key)?.sample : null) ?? null,
    })),
  };
}
