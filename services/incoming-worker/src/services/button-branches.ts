/**
 * A buttons step with a branch per button (Omer A5, 2026-12-01): shared by flow-executor and the comment walker.
 */
type GraphNode = { id: string; type: string; data?: any };
type GraphEdge = { source: string; target: string; sourceHandle?: string | null };

/** The step branches by its buttons: one of its edges leaves by a button's, "other" or "timeout" handle. */
export function hasButtonBranches(nodeId: string, edges: GraphEdge[]): boolean {
  return edges.some((e) => e.source === nodeId && typeof e.sourceHandle === "string" && (/^btn:/.test(e.sourceHandle) || e.sourceHandle === "other" || e.sourceHandle === "timeout"));
}

/** Which branch of a buttons step the reply takes: the tapped reply button (by its id, or its title typed), else "other". */
export function buttonBranch(node: GraphNode, message: string, replyPayload?: string | null): string {
  const opts: any[] = (Array.isArray(node.data?.buttons) ? node.data.buttons : []).filter((b: any) => b?.type !== "url");
  const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const byId = replyPayload ? opts.find((o) => norm(o?.id) === norm(replyPayload)) : undefined;
  const byTitle = !byId && message ? opts.find((o) => norm(o?.title) === norm(message)) : undefined;
  const hit = byId ?? byTitle;
  return hit ? `btn:${hit.id}` : "other";
}

