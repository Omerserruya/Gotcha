/**
 * Product cards on Instagram and Messenger (Instagram plan, cards, 2026-12-14): one generic template carousel.
 *
 * Meta's limits (the same ones probed on prod 2026-12-01 for the private reply): up to 10 elements, a title and a
 * subtitle of at most 80 characters each, an https image, a button title of at most 20 characters. Each card has one
 * web_url button, its text the short line services/ai made for the product (its title cut to 20 when there is none).
 * Facts (price, stock) are in the subtitle, built from the live store read, never from a model.
 */

export const MAX_PRODUCT_CARDS = 10;
export const CARD_TITLE_MAX = 80;
export const CARD_SUBTITLE_MAX = 80;
export const CARD_BUTTON_MAX = 20;

export interface ProductCardElement {
  title: string;
  subtitle?: string | null;
  imageUrl?: string | null;
  /** The product page (https). A card without one is dropped: its button has nowhere to go. */
  url: string;
  /** The button text; the title cut to 20 when empty. */
  button?: string | null;
}

/** Cut to n characters, by code point, so an emoji or a Hebrew letter is never split. */
export function cutTo(text: string, n: number): string {
  const chars = Array.from(String(text ?? "").replace(/\s+/g, " ").trim());
  return chars.length <= n ? chars.join("") : chars.slice(0, n).join("").trim();
}

function https(u: unknown): string | null {
  if (typeof u !== "string") return null;
  try {
    const url = new URL(u);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The template payload, or null when no card can be sent. */
export function productCardsPayload(cards: ProductCardElement[]): Record<string, unknown> | null {
  const elements = (cards ?? [])
    .map((c) => {
      const url = https(c?.url);
      const title = cutTo(c?.title ?? "", CARD_TITLE_MAX);
      if (!url || !title) return null;
      const subtitle = c.subtitle ? cutTo(c.subtitle, CARD_SUBTITLE_MAX) : "";
      const image = https(c.imageUrl);
      const button = cutTo(c.button || title, CARD_BUTTON_MAX);
      return {
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(image ? { image_url: image } : {}),
        default_action: { type: "web_url", url },
        buttons: [{ type: "web_url", url, title: button }],
      };
    })
    .filter(Boolean)
    .slice(0, MAX_PRODUCT_CARDS);
  return elements.length ? { template_type: "generic", elements } : null;
}
