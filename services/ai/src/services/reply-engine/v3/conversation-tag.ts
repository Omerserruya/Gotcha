/**
 * The AI employee tags a conversation (2026-12-15, Omer via Supervisor): one of the workspace's EXISTING conversation
 * tags, by its exact name, when the owner's own employee rules say so. The engine holds no tagging logic of its own:
 * it shows the model the names, and the conversation service applies its tag rules (setConversationTag, addedBy
 * "ai_agent", audited there as conversation.tag_added with actor "ai"). It never creates a tag.
 */
import { getInternalServiceKey } from "@chatcenter/shared";

export interface TagDeps {
  names: (tenantId: string) => Promise<string[]>;
  add: (tenantId: string, conversationId: string, name: string) => Promise<{ outcome: string }>;
}

const BASE = () => (process.env.CONVERSATION_SERVICE_URL || "http://conversation:4002").replace(/\/$/, "");
const headers = (tenantId: string) => ({ "content-type": "application/json", "x-internal-key": getInternalServiceKey(), "x-tenant-id": tenantId });
const NAMES_TTL_MS = 60_000;
const cache = new Map<string, { at: number; names: string[] }>();

export const liveTagDeps: TagDeps = {
  async names(tenantId) {
    const hit = cache.get(tenantId);
    if (hit && Date.now() - hit.at < NAMES_TTL_MS) return hit.names;
    const r = await fetch(`${BASE()}/internal/conversation-tags`, { headers: headers(tenantId), signal: AbortSignal.timeout(1500) });
    if (!r.ok) throw new Error(`tags ${r.status}`);
    const names = ((await r.json()) as any)?.data;
    const list = Array.isArray(names) ? names.map(String).slice(0, 50) : [];
    cache.set(tenantId, { at: Date.now(), names: list });
    return list;
  },
  async add(tenantId, conversationId, name) {
    const r = await fetch(`${BASE()}/internal/conversations/${encodeURIComponent(conversationId)}/ai-tag`, { method: "POST", headers: headers(tenantId), body: JSON.stringify({ name }), signal: AbortSignal.timeout(3000) });
    if (!r.ok) return { outcome: `error_${r.status}` };
    return { outcome: String(((await r.json()) as any)?.data?.outcome ?? "error") };
  },
};

/** Test-only. */
export function __clearTagNames(): void { cache.clear(); }

/** The prompt block: the names only, and that the owner's rules decide. Null when the workspace has none. */
export function tagNote(names: string[]): string | null {
  if (!names.length) return null;
  return `## Conversation tags this business uses\n${names.map((n) => `- ${n}`).join("\n")}\n` +
    "Set respond.tag to one of these names, exactly as written, only when one of the owner's rules says to tag the conversation that way. Otherwise tag is null. Never another name; never a new tag.";
}

/** The name the model asked for, when it is one of the workspace's names exactly (after trimming); else null. */
export function pickedTag(asked: unknown, names: string[]): string | null {
  if (typeof asked !== "string") return null;
  const t = asked.trim();
  return t && names.includes(t) ? t : null;
}
