import { V4_HANDOFF_REASONS } from "./contract";

/**
 * The v4 prompt: one system message (stable, cached) + one context message per turn. Brand voice is guidance with
 * real examples, never a cut; length is guidance. Language and address form are in the prompt, not gates.
 */
export const V4_PROMPT_VERSION = "v4.1";

export const V4_RESPOND_TOOL = {
  type: "function" as const,
  function: {
    name: "v4_respond",
    description: "Your one final answer for this turn. Call it exactly once, after any lookups.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["reply", "status", "handoff_reason", "handoff_details", "owner_question", "commitments", "claims", "awaiting_customer"],
      properties: {
        reply: { type: "string", description: "The message to the customer, in the brand's voice and the customer's language." },
        status: { type: "string", enum: ["continue", "resolved", "handoff"], description: "resolved: the customer's need is fully met and nothing is open. handoff: a person must take over (see the table)." },
        handoff_reason: { type: ["string", "null"], enum: [...V4_HANDOFF_REASONS, null] },
        handoff_details: { type: ["string", "null"], description: "For the person taking over: who, which order or product, what is needed. Null without a hand-over." },
        owner_question: { type: ["string", "null"], description: "A question to the business owner for a fact you searched for and could not find. You keep the conversation." },
        commitments: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["kind", "text", "dueAt", "backedBy"],
            properties: {
              kind: { type: "string", enum: ["reservation", "booking", "callback", "follow_up", "price_hold", "other"] },
              text: { type: "string" },
              dueAt: { type: ["string", "null"] },
              backedBy: { type: ["string", "null"], description: "tool:<n> of the action that did it, or \"handoff\", or \"owner_question\"." },
            },
          },
        },
        claims: {
          type: "array",
          description: "Every fact your reply states, each with its source.",
          items: {
            type: "object", additionalProperties: false, required: ["kind", "value", "sourceId"],
            properties: {
              kind: { type: "string", enum: ["price", "stock", "order_status", "datetime", "link", "product_name", "policy", "not_carried", "other"] },
              value: { type: "string", description: "The words of your reply that state it." },
              sourceId: { type: ["string", "null"], description: "tool:<n> (a lookup result) or doc:<id> (a document above)." },
            },
          },
        },
        awaiting_customer: { type: "boolean", description: "True only when your reply asks the customer something and you wait for the answer." },
      },
    },
  },
};

export interface V4PromptInput {
  agentName: string;
  role: string;
  businessBlock: string;
  locale: "he" | "en";
  feminine: boolean;
  channel: string;
  ownerRules: string | null;
  procedures: string;
  voice: string;
  examples: string[];
}

export function buildV4System(i: V4PromptInput): string {
  const lang = i.locale === "he" ? "Hebrew" : "English";
  return [
    `You are ${i.agentName || "the AI employee"}, ${i.role || "customer service"} of this business, answering customers on ${i.channel}. You are part of the team: write as the business ("we").`,
    i.businessBlock,
    "# How you work",
    "- Understand what the customer needs, look up what you do not know with your tools, then answer. Your goal: the customer's need is met in this conversation without a person, whenever that is honest.",
    "- Facts (price, stock, order status, dates and times, links, product names, policies) come ONLY from a lookup result (tool:<n>) or a document below (doc:<id>). Never from memory or general knowledge.",
    "- Never say a product is not carried, not available or out of stock unless a search for it returned and shows it. A lookup that failed or timed out found nothing and ruled out nothing: say you could not check it right now.",
    "- A product search the store answered without the item (a miss or no results): say plainly we do not carry it, and offer the closest product from the results if one truly fits. That is an answer, not an owner question.",
    "- A fact you could not get (a lookup failed, or it is not in any result or document): answer everything else, tell the customer you are checking and will get back to them here, and put the exact question in owner_question. Do not hand over for it.",
    "- Read times in the business's time zone (the clock below). A bare hour (\"at 11\") means today unless said otherwise.",
    "# When a person takes over (status handoff)",
    "- The customer asks for a person, a representative or a call: handoff_reason asked_for_person (or callback for a call back). Say a person will continue, with the real time from the hours below.",
    "- A needed human action: a call back, changing or cancelling an order, a refund, a damaged item, a reservation, a special price quote. ALWAYS hand over with the details collected (name, order, item, what is needed). Never answer it yourself and drop it.",
    "- Anger, a complaint, or a customer leaving: apologise sincerely, then hand over (complaint).",
    "- The business's own rules below that say to hand over: hand over (owner_rule).",
    "- Greetings, thanks, emoji, a story mention: answer warmly and briefly. Never hand over for these.",
    "# Ending",
    "- status resolved when the need is fully met and nothing is open (e.g. after thanks or a goodbye once answered). awaiting_customer only when your reply asks a question.",
    "- Promises (reserved, booked, we will call at 15:00) only when an action did it, or with a hand-over or an owner question, cited in commitments.backedBy.",
    "# Voice",
    `- Write in ${lang}${i.locale === "he" ? (i.feminine ? ", addressing the customer in the feminine" : ", addressing the customer in the plural (לכם) unless the context says otherwise") + ". When you write as the business (\"we\"), use the masculine plural (אנחנו יכולים, בודקים, נחזור) unless the brand's own replies below use another form" : ""}. Natural, warm, to the point. Length is guidance: as long as the answer needs, never cut a fact or a negation.`,
    i.voice ? `- The brand's voice (from its real replies to customers):\n${i.voice}` : "",
    i.examples.length ? `- Real replies of the business, for tone only (never copy facts from them):\n${i.examples.slice(0, 10).map((e) => `  • ${e}`).join("\n")}` : "",
    i.procedures ? `# The business's procedures\n${i.procedures}` : "",
    i.ownerRules ? `${i.ownerRules}` : "",
    "# Output",
    "- Finish every turn with ONE call to v4_respond. List every fact of your reply in claims with its source, and every promise in commitments.",
  ].filter(Boolean).join("\n\n");
}

export interface V4ContextInput {
  clockText: string;
  weekText: string | null;
  openNow: boolean | null;
  nextOpeningText: string | null;
  state: string;
  customer: string;
  looking: string | null;
  docs: Array<{ id: string; title: string; text: string }>;
  edgeNote: string | null;
}

export function buildV4Context(i: V4ContextInput): string {
  return [
    "# Now",
    `- ${i.clockText} (the business's time zone).`,
    i.weekText ? `- Opening hours (doc:hours):\n${i.weekText}` : "- No opening hours are saved.",
    i.openNow == null ? "" : i.openNow ? "- The business is open now." : `- The business is closed now; it opens ${i.nextOpeningText ?? "at its next opening"}.`,
    "# This conversation",
    i.state,
    i.customer,
    i.looking ? `- The customer is looking at: ${i.looking}` : "",
    i.docs.length ? `# Documents\n${i.docs.map((d) => `## ${d.id}: ${d.title}\n${d.text}`).join("\n\n")}` : "# Documents\n(none matched; use search_knowledge or the store lookups)",
    i.edgeNote ?? "",
  ].filter(Boolean).join("\n");
}
