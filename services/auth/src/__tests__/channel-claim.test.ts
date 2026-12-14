import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", () => ({
  prisma: {},
  withCrossTenantAccess: (fn: () => unknown) => fn(),
  writeAudit: vi.fn(),
}));

import { heldElsewhere, releasedExternalId, takeOverFromOtherTenant } from "../lib/channel-claim";

const NOW = new Date("2026-12-14T14:00:00Z");
const row = (over: Partial<Record<string, unknown>> = {}) =>
  ({ id: "row-old", tenantId: "tenant-a", channel: "INSTAGRAM", externalId: "1784", isActive: true, connectionStatus: "ERROR", ...over }) as any;

function deps(count = 1) {
  const updateMany = vi.fn(async () => ({ count }));
  const audit = vi.fn(async () => undefined);
  return { db: { channelAccount: { updateMany } }, audit, now: NOW, updateMany };
}

describe("a new connect takes a Meta account over from another workspace", () => {
  it("an ACTIVE row in ERROR on another workspace: disconnected, credentials cleared, id released", async () => {
    const d = deps();
    expect(await takeOverFromOtherTenant(row(), "tenant-b", "user-b", d)).toBe(true);
    expect(d.updateMany).toHaveBeenCalledWith({
      where: { id: "row-old", externalId: "1784" },
      data: expect.objectContaining({
        externalId: releasedExternalId("1784", NOW),
        isActive: false,
        connectionStatus: "DISCONNECTED",
        credentials: {},
        lastError: expect.stringMatching(/^\[CHANNEL_TAKEN_OVER\] /),
      }),
    });
  });

  it("a CONNECTED row is taken over too: the person passed Meta's login for it", async () => {
    const d = deps();
    expect(await takeOverFromOtherTenant(row({ connectionStatus: "CONNECTED" }), "tenant-b", "user-b", d)).toBe(true);
  });

  it("a DISCONNECTED, inactive row is taken over", async () => {
    const d = deps();
    expect(await takeOverFromOtherTenant(row({ connectionStatus: "DISCONNECTED", isActive: false }), "tenant-b", null, d)).toBe(true);
  });

  it("both workspaces get an audit entry, each naming the other", async () => {
    const d = deps();
    await takeOverFromOtherTenant(row({ channel: "MESSENGER", externalId: "page-1" }), "tenant-b", "user-b", d);
    expect(d.audit).toHaveBeenCalledTimes(2);
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-a", action: "channel.taken_over", targetId: "row-old", metadata: expect.objectContaining({ byTenantId: "tenant-b", channel: "MESSENGER" }) }));
    expect(d.audit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-b", actorId: "user-b", action: "channel.took_over", metadata: expect.objectContaining({ fromTenantId: "tenant-a" }) }));
  });

  it("the same workspace reconnecting keeps its own row and history: nothing is released", async () => {
    const d = deps();
    const own = row({ tenantId: "tenant-b", connectionStatus: "DISCONNECTED", isActive: false });
    expect(heldElsewhere(own, "tenant-b")).toBe(false);
    expect(await takeOverFromOtherTenant(own, "tenant-b", "user-b", d)).toBe(false);
    expect(d.updateMany).not.toHaveBeenCalled();
    expect(d.audit).not.toHaveBeenCalled();
  });

  it("a row that changed meanwhile is left alone and nothing is audited", async () => {
    const d = deps(0);
    expect(await takeOverFromOtherTenant(row(), "tenant-b", "user-b", d)).toBe(false);
    expect(d.audit).not.toHaveBeenCalled();
  });

  it("the released id can never match an inbound lookup by a real Meta id", () => {
    const r = releasedExternalId("17841425906549983", NOW);
    expect(r).not.toBe("17841425906549983");
    expect(r.startsWith("17841425906549983:released:")).toBe(true);
    expect(/^\d+$/.test(r)).toBe(false);
  });

  it("no row, or a row of this workspace: not held elsewhere", () => {
    expect(heldElsewhere(null, "tenant-b")).toBe(false);
    expect(heldElsewhere(row({ tenantId: "tenant-b" }), "tenant-b")).toBe(false);
    expect(heldElsewhere(row(), "tenant-b")).toBe(true);
  });
});
