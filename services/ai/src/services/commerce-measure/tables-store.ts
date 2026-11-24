/**
 * The durable commerce store (2026-11-24): the commerce_events and commerce_link_tokens tables
 * (migration 20261124150000_commerce_measurement). Used only once those tables exist (store.ts checks).
 *
 * - each add, failure and order is one row; (tenant, dedupeKey) is unique, so an order counts once even when two
 *   pollers or webhooks race
 * - a conversation has one token (conversation_id is unique); a race reads back the winner's
 * - ids and amounts only
 */
import crypto from "crypto";
import { prisma } from "@chatcenter/shared";
import { lineValue, orderKey, type CommerceRow, type CommerceStore, type WriteResult } from "./store";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export function newLinkToken(): string {
  let t = "";
  for (let i = 0; i < 10; i++) t += BASE62[crypto.randomInt(62)];
  return t;
}

const isUniqueViolation = (err: any) => err?.code === "P2002";
const n = (v: any): number | null => (v == null ? null : Number(v));

export function tablesCommerceStore(db: any = prisma, mint: () => string = newLinkToken): CommerceStore {
  const create = async (data: Record<string, unknown>): Promise<WriteResult> => {
    try {
      await db.commerceEvent.create({ data });
      return "recorded";
    } catch (err) {
      if (isUniqueViolation(err)) return "duplicate";
      throw err;
    }
  };
  return {
    durable: true,
    recordAddToCart: (e) => create({
      tenantId: e.tenantId, kind: "add_to_cart", conversationId: e.conversationId, channel: e.channel, source: e.source,
      storePlatform: e.storePlatform, productId: e.productId, variantId: e.variantId, quantity: e.quantity,
      unitPrice: e.unitPrice, currency: e.currency, lineValue: lineValue(e.unitPrice, e.quantity), dedupeKey: e.dedupeKey, at: e.at,
    }),
    recordAddToCartFailed: (e) => create({
      tenantId: e.tenantId, kind: "add_to_cart_failed", conversationId: e.conversationId, channel: e.channel, source: e.source,
      storePlatform: e.storePlatform, failCode: e.code, dedupeKey: e.dedupeKey, at: e.at,
    }),
    recordAttributedOrder: (e) => create({
      tenantId: e.tenantId, kind: "order_attributed", conversationId: e.conversationId, channel: e.channel,
      storePlatform: e.storePlatform, orderId: e.orderId, orderTotal: e.total, currency: e.currency, matchedBy: e.matchedBy,
      dedupeKey: orderKey(e.storePlatform, e.orderId), at: e.at,
    }),
    async hasOrder(tenantId, platform, orderId) {
      const row = await db.commerceEvent.findUnique({ where: { tenantId_dedupeKey: { tenantId, dedupeKey: orderKey(platform, orderId) } }, select: { id: true } });
      return !!row;
    },
    async linkToken(tenantId, conversationId, channel) {
      const existing = await db.commerceLinkToken.findUnique({ where: { conversationId }, select: { token: true, tenantId: true } });
      if (existing) return existing.tenantId === tenantId ? existing.token : null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const row = await db.commerceLinkToken.create({ data: { token: mint(), tenantId, conversationId, channel }, select: { token: true } });
          return row.token;
        } catch (err) {
          if (!isUniqueViolation(err)) throw err;
          // Another turn minted this conversation's token first, or (once in ~10^17) the token was taken.
          const won = await db.commerceLinkToken.findUnique({ where: { conversationId }, select: { token: true, tenantId: true } });
          if (won) return won.tenantId === tenantId ? won.token : null;
        }
      }
      return null;
    },
    async conversationForToken(tenantId, token) {
      const row = await db.commerceLinkToken.findUnique({ where: { token }, select: { tenantId: true, conversationId: true, channel: true } });
      return row && row.tenantId === tenantId ? { conversationId: row.conversationId, channel: row.channel } : null;
    },
    async rows(tenantId, from, to): Promise<CommerceRow[]> {
      const rows: any[] = await db.commerceEvent.findMany({
        where: { tenantId, at: { gte: from, lte: to } },
        select: { kind: true, at: true, source: true, storePlatform: true, quantity: true, unitPrice: true, lineValue: true, currency: true, orderTotal: true, matchedBy: true, failCode: true },
        orderBy: { at: "asc" },
        take: 200_000,
      });
      return rows.map((r) => ({
        kind: r.kind, at: new Date(r.at), source: r.source ?? null, storePlatform: r.storePlatform, quantity: r.quantity ?? null,
        unitPrice: n(r.unitPrice), lineValue: n(r.lineValue), currency: r.currency ?? null, orderTotal: n(r.orderTotal),
        matchedBy: r.matchedBy ?? null, failCode: r.failCode ?? null,
      }));
    },
  };
}
