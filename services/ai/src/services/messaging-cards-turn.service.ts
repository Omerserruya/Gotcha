/**
 * Product cards on Instagram and Messenger (Instagram plan, cards, 2026-12-14). The widget's product turn, for a DM:
 *
 * - The same Woo card builder as the widget (buildWooCards: the store's live read, published products only), so the
 *   row has the same `commerce` payload and the inbox draws it as it draws the widget's cards.
 * - Beside it, `channelCards`: what the channel's carousel shows (product-cards-template in shared). The subtitle is
 *   the live price and stock; the button is the brand-voice line (card-button-line.service), the title cut to 20
 *   when there is none. A model never writes a price or a stock word.
 * - Null on any other channel, when the tenant has no connected Woo store, or when the turn's product cards are
 *   not switched on for the tenant (messagingCardsEnabled: MESSAGING_CARDS=on, MESSAGING_CARDS_TENANTS).
 */
import { prisma, MAX_CAROUSEL_ITEMS, MAX_WHATSAPP_CARDS, type WooProductCard, type ProductCardElement } from "@chatcenter/shared";
import { buildWooCards, shownProducts, type WooTurn } from "./woo-chat-turn.service";
import { connectedWooStore } from "./website-widget.service";
import { cardButtonLines } from "./card-button-line.service";

export const MESSAGING_CARD_CHANNELS: ReadonlySet<string> = new Set(["INSTAGRAM", "MESSENGER", "WHATSAPP"]);

/**
 * Product cards on messaging channels are opt-in (Supervisor, 2026-12-14; the BOUGHT_TOGETHER pattern): off unless
 * MESSAGING_CARDS=on. MESSAGING_CARDS_TENANTS (comma-separated tenant ids), when set, limits them to those tenants;
 * Omer chooses the tenants at release. Before this, unset meant on, which would have switched cards on for every tenant
 * with a Woo store and a live channel (7 on prod). The photo-describing jobs use the same gate, so a tenant without
 * cards costs no vision calls.
 */
export function messagingCardsOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.MESSAGING_CARDS ?? "off").trim().toLowerCase() === "on";
}

/** Cards for this tenant: the switch is on, and the tenant list (when set) names it. */
export function messagingCardsEnabled(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!messagingCardsOn(env) || !tenantId) return false;
  const only = String(env.MESSAGING_CARDS_TENANTS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return !only.length || only.includes(tenantId);
}

/** The fixed words of a card's subtitle (Omer approved HE and EN and the "·" separator, 2026-12-14). */
export const SUBTITLE_WORDS = {
  he: { inStock: "במלאי", outOfStock: "אזל מהמלאי", priceOnSite: "המחיר באתר", from: "החל מ" },
  en: { inStock: "In stock", outOfStock: "Out of stock", priceOnSite: "Price on the site", from: "From" },
} as const;

const SYMBOLS: Record<string, string> = { ILS: "₪", USD: "$", EUR: "€", GBP: "£" };
const HEBREW = /[֐-׿]/;

/** The card's language: Hebrew when its title is. */
export function cardLocale(title: string): "he" | "en" {
  return HEBREW.test(String(title ?? "")) ? "he" : "en";
}

function money(price: string | null, currency: string | null): string | null {
  const n = Number(price);
  if (price == null || price === "" || !Number.isFinite(n) || n <= 0) return null;
  const amount = Number.isInteger(n) ? String(n) : n.toFixed(2);
  const sym = currency ? SYMBOLS[currency.toUpperCase()] : undefined;
  return sym ? `${sym}${amount}` : currency ? `${amount} ${currency.toUpperCase()}` : amount;
}

/** Price and stock, from the store's card only: "₪120 · במלאי". */
export function cardSubtitle(card: Pick<WooProductCard, "title" | "price" | "currency" | "available"> & { priceOnSite?: true; priceFrom?: true }): string {
  const w = SUBTITLE_WORDS[cardLocale(card.title)];
  const amount = card.priceOnSite ? null : money(card.price, card.currency);
  const price = amount ? (card.priceFrom ? `${w.from}${cardLocale(card.title) === "he" ? "" : " "}${amount}` : amount) : card.priceOnSite ? w.priceOnSite : null;
  const stock = card.available ? w.inStock : w.outOfStock;
  return [price, stock].filter(Boolean).join(" · ");
}

/** The channel's carousel elements for the store's cards. */
/** How long the cards wait for their lines (inside the engine's 2.5 s card wait); a late line is still cached. */
export const CARD_LINE_WAIT_MS = 1200;

export async function channelCardsFor(tenantId: string, cards: WooProductCard[], lines = cardButtonLines, waitMs = CARD_LINE_WAIT_MS): Promise<ProductCardElement[]> {
  const linesP = lines(tenantId, cards.map((c) => ({ productId: c.productId, title: c.title }))).catch(() => new Map<string, string>());
  const late = new Promise<Map<string, string>>((r) => setTimeout(() => r(new Map()), waitMs));
  const byId = await Promise.race([linesP, late]);
  return cards.map((c) => ({
    title: c.title,
    subtitle: cardSubtitle(c as any),
    imageUrl: c.imageUrl,
    url: c.productUrl,
    button: byId.get(c.productId) ?? null,
  }));
}

/** Null for every conversation that is not an Instagram, Messenger or WhatsApp chat of a tenant with a connected Woo store. */
export async function prepareMessagingCardsTurn(opts: { tenantId: string; conversationId: string }): Promise<WooTurn | null> {
  if (!messagingCardsEnabled(opts.tenantId)) return null;
  const conv = await prisma.conversation.findFirst({
    where: { id: opts.conversationId, tenantId: opts.tenantId },
    select: { channel: true, channelAccountId: true },
  });
  if (!conv || !MESSAGING_CARD_CHANNELS.has(String(conv.channel)) || !conv.channelAccountId) return null;
  const store = await connectedWooStore(opts.tenantId);
  if (!store) return null;

  const turn: WooTurn = {
    provider: "woocommerce",
    storeUrl: store.storeUrl,
    channelAccountId: conv.channelAccountId,
    productMessagingEnabled: true,
    suggestComplementary: false,
    addToCartEnabled: false,
    // WhatsApp sends each card as its own message, at most MAX_WHATSAPP_CARDS (2, whatsapp-product-cards in shared).
    carouselSize: conv.channel === "WHATSAPP" ? MAX_WHATSAPP_CARDS : MAX_CAROUSEL_ITEMS,
    staged: [],
    shown: await shownProducts(opts.tenantId, opts.conversationId),
    sendShopifyProducts: async () => ({ ok: false, reason: "not_ready" }),
  };
  turn.sendShopifyProducts = async (args) => {
    const built = await buildWooCards(opts.tenantId, turn, false, args.products);
    if ("reason" in built) return { ok: false, reason: built.reason };
    const channelCards = await channelCardsFor(opts.tenantId, built.cards);
    turn.staged.push({ ...built.record, metadata: { ...built.record.metadata, channelCards } });
    return { ok: true, products: built.cards.map((c) => ({ title: c.title, price: c.price, currency: c.currency ?? "", available: c.available })) };
  };
  return turn;
}
