/**
 * Product cards on WhatsApp (2026-12-14, Supervisor; the card shape is Instagram-Team's ProductCardElement).
 *
 * WhatsApp has no carousel for a free-form reply, so each card is its own interactive cta_url message: the product
 * image as the header, the title (bold) and the subtitle (price and stock, from the store's live read) as the body,
 * and one URL button to the product page. At most 2 per reply (Omer 2026-12-15; it was 3), so a reply never floods
 * the chat.
 *
 * A card whose cta_url Meta refuses (an image format it will not take as a header, an old client) is sent again
 * without the header, then as plain text with the link, so the person still gets the product. All of this is
 * free-form: it goes out only inside the 24-hour customer-service window (the caller checks).
 */
import { cutTo, type ProductCardElement } from "./product-cards-template";

export const MAX_WHATSAPP_CARDS = 2;
/** Meta: the cta_url display_text is at most 20 characters; the body at most 1024. */
export const WA_BUTTON_MAX = 20;
const WA_BODY_MAX = 1024;

function https(u: unknown): string | null {
  if (typeof u !== "string") return null;
  try {
    const url = new URL(u);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export interface WhatsAppCard {
  title: string;
  subtitle: string;
  imageUrl: string | null;
  url: string;
  button: string;
}

/** The cards WhatsApp can send: an https page and a title each, at most MAX_WHATSAPP_CARDS, in order. */
export function whatsappCards(cards: ProductCardElement[]): WhatsAppCard[] {
  return (cards ?? [])
    .map((c) => {
      const url = https(c?.url);
      const title = cutTo(c?.title ?? "", 200);
      if (!url || !title) return null;
      return {
        title,
        subtitle: c.subtitle ? cutTo(c.subtitle, 200) : "",
        imageUrl: https(c.imageUrl),
        url,
        button: cutTo(c.button || c.title, WA_BUTTON_MAX),
      };
    })
    .filter((c): c is WhatsAppCard => !!c)
    .slice(0, MAX_WHATSAPP_CARDS);
}

/** The body text of one card: "*title*\nsubtitle". */
export function whatsappCardBody(card: WhatsAppCard): string {
  // Not cutTo: it folds whitespace, and the line break between the title and the price line must stay.
  const body = card.subtitle ? `*${card.title}*\n${card.subtitle}` : `*${card.title}*`;
  return Array.from(body).slice(0, WA_BODY_MAX).join("");
}

/** The interactive cta_url payload for one card; `withImage` false drops the header. */
export function whatsappCtaUrl(card: WhatsAppCard, withImage = true): Record<string, unknown> {
  return {
    type: "cta_url",
    ...(withImage && card.imageUrl ? { header: { type: "image", image: { link: card.imageUrl } } } : {}),
    body: { text: whatsappCardBody(card) },
    action: { name: "cta_url", parameters: { display_text: card.button, url: card.url } },
  };
}

/** The plain-text form of one card, its link on its own line so WhatsApp previews it. */
export function whatsappCardText(card: WhatsAppCard): string {
  return `${whatsappCardBody(card)}\n${card.url}`;
}
