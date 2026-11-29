/**
 * Command Center live actions (item 6): ONE registry of what the assistant may
 * propose in a Home thread. The model proposes through a tool; nothing is
 * written until the thread's owner confirms the block in the chat (that
 * confirm is the approval: there is no HITL queue for these).
 *
 * Each kind is one entry: { kind, presentation, permission, tool, validate,
 * toBlock, execute }. A new kind is one more `registerActionKind` call.
 *
 * A block is saved inside AssistantMessage.blocks (JSON, no migration). What
 * the kind needs to run (`input`) is saved with it and never leaves the
 * server: every block that goes out passes `publicBlock`.
 */
import crypto from "crypto";
import { hasPermission, type PermissionPrincipal, type Viewer } from "@chatcenter/shared";

export type ActionPresentation = "write" | "reply" | "connect" | "destructive";
export type ActionState = "proposed" | "running" | "done" | "failed" | "declined" | "expired";

export interface Field { key: string; label: string; value: string }
export interface WriteDetails {
  target: { type: "rule" | "knowledge_document" | "business_hours" | "learning_run"; id: string | null; label: string };
  before: Field[] | null;
  after: Field[];
}
export interface ReplyDetails { conversationId: string; customerName: string; channel: string; text: string; conversationPath: string }
export interface ConnectDetails { target: { type: "channel" | "integration"; slug: string; label: string }; connectPath: string }

/** A success names what it made and where it is in the app (an app path); a failure names why. */
export interface ActionDone { targetType: string; targetId: string; label: string; linkPath: string }
export type ActionResult = ActionDone | { reason: string };

export interface ActionBlock {
  type: "action";
  actionId: string;
  kind: string;
  presentation: ActionPresentation;
  summary: string;
  details: unknown;
  state: ActionState;
  result?: ActionResult;
  /** Who decided; null when the system settled it (a connect block whose target got connected). */
  decidedBy?: string | null;
  decidedAt?: string;
  confirmWord?: string;
  /** An async kind's run, once confirmed (its events: GET /threads/:id/runs/:runId/events). */
  runId?: string;
}

/** As saved: the public block plus what the kind needs to run (server only). */
export interface StoredActionBlock extends ActionBlock { input?: unknown }

/** Who may confirm: the permission, else one of the roles (SYSTEM_ADMIN always). */
export interface ActionPermission { permission: string | null; roles: string[] }

export interface ProposeCtx {
  tenantId: string;
  userId: string;
  viewer?: Viewer;
  locale: "he" | "en";
  authToken?: string;
  canReadKnowledge?: boolean;
  /** The thread's period (workspace days), the default of a date range. */
  defaultPeriod?: { from: string; to: string };
}

export interface Proposal<I = unknown> { input: I; summary: string; details: unknown; confirmWord?: string }

export interface ExecCtx<I = unknown> {
  tenantId: string;
  userId: string;
  viewer?: Viewer;
  /** The confirming user's own bearer token (never the internal key). */
  authToken?: string;
  locale: "he" | "en";
  input: I;
  block: StoredActionBlock;
  /** What the user changed when confirming (a reply's edited text). */
  edit: { text?: string };
  threadId: string;
  messageId: string;
}

export type ExecOutcome =
  | { state: "done"; result: ActionDone; details?: unknown }
  | { state: "failed"; reason: string; details?: unknown; http?: { status: number; code: string; permissions?: string[] } }
  | { state: "running"; runId: string; done: Promise<{ state: "done" | "failed"; result: ActionResult }> };

export interface ToolSchema { name: string; description: string; parameters: Record<string, unknown> }

export interface ActionKindDef<I = any> {
  kind: string;
  presentation: ActionPresentation;
  /** null: nothing to decide (a connect link); a decision POST is refused. */
  permission: ActionPermission | null;
  /** The tool the Command Center model calls to PROPOSE it (null: not offered to the model). */
  tool: ToolSchema | null;
  validate(args: unknown, ctx: ProposeCtx): Promise<Proposal<I> | { error: string }>;
  toBlock(p: Proposal<I>, actionId: string): StoredActionBlock;
  /** Before anything is decided: a refusal leaves the block as it is (null = go on). */
  precheck?(ctx: ExecCtx<I>): Promise<{ status: number; body: Record<string, unknown> } | null>;
  execute?(ctx: ExecCtx<I>): Promise<ExecOutcome>;
}

const REGISTRY = new Map<string, ActionKindDef>();

export function registerActionKind<I>(def: ActionKindDef<I>): void {
  REGISTRY.set(def.kind, def as ActionKindDef);
}
/** For tests: a kind registered only for the test. */
export function unregisterActionKind(kind: string): void {
  REGISTRY.delete(kind);
}
export function actionKind(kind: string): ActionKindDef | null {
  return REGISTRY.get(kind) ?? null;
}
export function actionKinds(): ActionKindDef[] {
  return [...REGISTRY.values()];
}
export function actionKindByTool(toolName: string): ActionKindDef | null {
  for (const d of REGISTRY.values()) if (d.tool?.name === toolName) return d;
  return null;
}

/**
 * The action card's own button, as the user sees it (frontend-v2 home.json, home.conversation.action: connect.go,
 * confirm). The answer points at it by name, so it must read exactly as on the card.
 */
export const ACTION_BUTTON: Record<"he" | "en", { connect: string; confirm: string }> = {
  he: { connect: "לחבר עכשיו", confirm: "לאשר" },
  en: { connect: "Connect now", confirm: "Confirm" },
};

export function actionButton(presentation: ActionPresentation, locale: "he" | "en"): string {
  const b = ACTION_BUTTON[locale] ?? ACTION_BUTTON.en;
  return presentation === "connect" ? b.connect : b.confirm;
}

/**
 * What the model is told after it proposed an action (2026-11-29, Omer via the Supervisor): the answer is one short
 * line pointing at the card's button. The card IS how it happens, so the answer never refuses ("I can't...") and never
 * says anything has opened or changed yet. Generic for every kind.
 */
export function proposalInstruction(presentation: ActionPresentation, locale: "he" | "en"): string {
  const button = actionButton(presentation, locale);
  const common =
    `Never say you cannot do it or are unable to, and never say that anything has opened, changed or been done: nothing has happened yet. ` +
    `Do not propose the same action again.`;
  return presentation === "connect"
    ? `A card with the button "${button}" is shown with your answer; no screen has opened. Write ONE short sentence saying that pressing "${button}" opens the screen where they connect it. ${common}`
    : `A card with the button "${button}" is shown with your answer. Write ONE short sentence saying what you prepared and that pressing "${button}" carries it out. ${common}`;
}

export const newActionId = () => `act_${crypto.randomBytes(9).toString("hex")}`;

/** The block every kind builds: proposed, with its words and what it will run on. */
export function standardBlock(kind: string, presentation: ActionPresentation) {
  return (p: Proposal<any>, actionId: string): StoredActionBlock => ({
    type: "action",
    actionId,
    kind,
    presentation,
    summary: p.summary,
    details: p.details,
    state: "proposed",
    ...(presentation === "destructive" ? { confirmWord: p.confirmWord ?? "" } : {}),
    input: p.input,
  });
}

export const isActionBlock = (b: unknown): b is StoredActionBlock =>
  !!b && typeof b === "object" && (b as any).type === "action" && typeof (b as any).actionId === "string";

/** A block as it leaves the server: never its `input`. */
export function publicBlock(b: StoredActionBlock): ActionBlock {
  const { input: _input, ...rest } = b;
  return rest;
}

export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

/** Every block of a message as the screen reads it: inputs gone, a proposal past 24 h shown expired. */
export function publicBlocks(blocks: unknown, proposedAt: Date | null, now = new Date()): unknown[] {
  const expired = !!proposedAt && now.getTime() - new Date(proposedAt).getTime() > PROPOSAL_TTL_MS;
  return (Array.isArray(blocks) ? blocks : []).map((b) => {
    if (!isActionBlock(b)) return b;
    const out = publicBlock(b);
    return expired && out.state === "proposed" && out.presentation !== "connect" ? { ...out, state: "expired" as const } : out;
  });
}

/** May this person confirm a kind with this permission? Permission first, then the roles. */
export async function mayDecide(p: PermissionPrincipal, perm: ActionPermission): Promise<boolean> {
  if (p.role === "SYSTEM_ADMIN") return true;
  if (perm.permission) {
    try {
      if (await hasPermission(p, perm.permission)) return true;
    } catch {
      // The resolver failed: the roles below still decide (requirePermissionOrRole's rule).
    }
  }
  return perm.roles.includes(String(p.role ?? ""));
}

/** The kinds this person may be offered: the ones they could confirm, and the ones with nothing to confirm. */
export async function allowedActionKinds(p: PermissionPrincipal): Promise<string[]> {
  const out: string[] = [];
  for (const d of REGISTRY.values()) {
    if (!d.permission || (await mayDecide(p, d.permission))) out.push(d.kind);
  }
  return out;
}
