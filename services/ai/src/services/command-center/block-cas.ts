/**
 * The one compare-and-set on a message's `blocks` JSON (item 6): a write lands
 * only while the blocks are exactly what was read, so two writers (two
 * confirms, a confirm and a thread read settling a connect block) can never
 * both move the same block. Every action block state change goes through here.
 */
import { prisma } from "@chatcenter/shared";
import type { Prisma } from "@prisma/client";
import { isActionBlock, type StoredActionBlock } from "./action-registry";

const CAS_TRIES = 6;

export type Mutate = (b: StoredActionBlock) => StoredActionBlock | null;

/**
 * Replace one action block, only while the message's blocks are what was read.
 * `mutate` returns null when the block is no longer in a state to change; the
 * current block is then returned as it is.
 */
export async function casBlock(messageId: string, actionId: string, mutate: Mutate): Promise<{ ok: boolean; block: StoredActionBlock | null }> {
  for (let i = 0; i < CAS_TRIES; i++) {
    const m = await prisma.assistantMessage.findUnique({ where: { id: messageId }, select: { blocks: true } });
    const blocks = Array.isArray(m?.blocks) ? (m!.blocks as unknown[]) : [];
    const at = blocks.findIndex((b) => isActionBlock(b) && b.actionId === actionId);
    if (at < 0) return { ok: false, block: null };
    const cur = blocks[at] as StoredActionBlock;
    const next = mutate(cur);
    if (!next) return { ok: false, block: cur };
    const written = blocks.map((b, j) => (j === at ? next : b));
    const r = await prisma.assistantMessage.updateMany({
      where: { id: messageId, blocks: { equals: blocks as Prisma.InputJsonValue } },
      data: { blocks: written as Prisma.InputJsonValue },
    });
    if (r.count === 1) return { ok: true, block: next };
  }
  // Contended past every try: report what is there now.
  const m = await prisma.assistantMessage.findUnique({ where: { id: messageId }, select: { blocks: true } });
  const cur = (Array.isArray(m?.blocks) ? (m!.blocks as unknown[]) : []).find((b) => isActionBlock(b) && b.actionId === actionId) as StoredActionBlock | undefined;
  return { ok: false, block: cur ?? null };
}
