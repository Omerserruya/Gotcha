/**
 * A Glassix API v1.2 stand-in for tests (2026-12-06). A real HTTP server on 127.0.0.1, so the client's requests,
 * headers, status handling and paging are exercised for real. It encodes the same ASSUMPTIONS as client.ts and
 * mapping.ts (Tier 0 answers 403, page links and attachment links expire, 429 carries Retry-After), so the first
 * real import corrects both in one place.
 *
 * Workspaces live under the path: GLASSIX_API_BASE = "<url>/{workspace}/api/v1.2".
 */
import http from "http";
import type { AddressInfo } from "net";

export interface MockGlassixState {
  workspace: string;
  apiKey: string;
  apiSecret: string;
  userName: string;
  /** Tier 0: every call answers 403. */
  tier0: boolean;
  tokenTtlSeconds: number;
  tickets: Array<Record<string, any>>;
  users: Array<Record<string, any>>;
  tags: Array<Record<string, any>>;
  cannedReplies: Array<Record<string, any>>;
  pageSize: number;
  /** Forced 429s: the next N calls to a path ("tickets/get", "tickets/list", ...) answer 429 with this Retry-After. */
  force429: Record<string, number>;
  retryAfterSeconds: string | null;
  /** Page links issued so far stop working (Glassix's 24-hour expiry). */
  expirePages: boolean;
  /** Attachment links stop working (Glassix's 3 to 6 hour expiry). */
  expireFiles: boolean;
  /** Tokens issued so far stop working (a revoked key answers 401 on token/get too when revokeKey is set). */
  revokeTokens: boolean;
  revokeKey: boolean;
  files: Record<string, { body: Buffer; contentType: string }>;
  /** tickets/list answers Glassix's 400 "Too many results" when a window holds more than this many tickets. */
  tooManyAbove: number | null;
  /** tickets/list answers a bare array with no paging object (an undocumented shape, read defensively). */
  bareList: boolean;
  /** Every request, "METHOD path", for assertions. */
  log: string[];
  /** Authorization headers seen on file downloads (must stay empty). */
  fileAuth: string[];
}

export interface MockGlassix {
  url: string;
  apiBase: string;
  state: MockGlassixState;
  close(): Promise<void>;
}

/** dd/MM/yyyy HH:mm:ss:ff, UTC. */
function parseGlassixDate(s: string | null): number {
  const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2}):(\d{2})$/.exec(s ?? "");
  if (!m) return NaN;
  return Date.UTC(+m[3]!, +m[2]! - 1, +m[1]!, +m[4]!, +m[5]!, +m[6]!, +m[7]! * 10);
}

/** since plus one calendar month, the day clamped to the month's end (31 Jan -> 28/29 Feb). */
function oneMonthAfter(ms: number): number {
  const d = new Date(ms);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).getUTCDate();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** The guidTransactionId the mock gives transaction n (Glassix transactions have no numeric id). */
export const mockGuid = (n: number) => `0f6daf80-6dd8-4c9d-8c2b-${String(n).padStart(12, "0")}`;

export async function startGlassixMock(init: Partial<MockGlassixState> = {}): Promise<MockGlassix> {
  const state: MockGlassixState = {
    workspace: "acme",
    apiKey: "key-1",
    apiSecret: "secret-1",
    userName: "owner@acme.test",
    tier0: false,
    tokenTtlSeconds: 10_800,
    tickets: [],
    users: [],
    tags: [],
    cannedReplies: [],
    pageSize: 100,
    force429: {},
    retryAfterSeconds: "2",
    expirePages: false,
    expireFiles: false,
    revokeTokens: false,
    revokeKey: false,
    files: {},
    tooManyAbove: null,
    bareList: false,
    log: [],
    fileAuth: [],
    ...init,
  };
  const tokens = new Set<string>();
  const pages = new Map<string, { since: number; until: number; offset: number }>();
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    state.log.push(`${req.method} ${u.pathname}`);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const parts = u.pathname.split("/").filter(Boolean);

    if (parts[0] === "files") {
      if (req.headers.authorization) state.fileAuth.push(String(req.headers.authorization));
      const f = state.files[parts[1] ?? ""];
      if (!f || state.expireFiles) { json(403, { error: "expired" }); return; }
      res.writeHead(200, { "content-type": f.contentType, "content-length": String(f.body.length) });
      res.end(f.body);
      return;
    }

    if (parts[0] !== state.workspace || parts[1] !== "api" || parts[2] !== "v1.2") { json(404, { error: "no such workspace" }); return; }
    const path = parts.slice(3).join("/");
    const key = path.startsWith("tickets/get") ? "tickets/get" : path.startsWith("tickets/list") ? "tickets/list" : path;

    if ((state.force429[key] ?? 0) > 0) {
      state.force429[key]! -= 1;
      json(429, { error: "Too Many Requests" }, state.retryAfterSeconds != null ? { "retry-after": state.retryAfterSeconds } : {});
      return;
    }
    if (state.tier0) { json(403, { error: "API is not available on your plan" }); return; }

    if (path === "token/get" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (state.revokeKey || body.apiKey !== state.apiKey || body.apiSecret !== state.apiSecret || body.userName !== state.userName) {
        json(400, { message: "Invalid 'apiKey' or 'apiSecret'." });
        return;
      }
      const t = `tok-${++seq}`;
      tokens.add(t);
      json(200, { access_token: t, token_type: "Bearer", expires_in: state.tokenTtlSeconds });
      return;
    }

    const auth = String(req.headers.authorization ?? "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!tokens.has(token) || state.revokeTokens) { json(401, { error: "unauthorized" }); return; }

    if (path === "users/allusers") { json(200, state.users); return; }
    if (path === "tenants/gettags") { json(200, state.tags); return; }
    if (path === "cannedreplies/getall") { json(200, state.cannedReplies); return; }

    const listPage = (since: number, until: number, offset: number) => {
      const inWindow = state.tickets
        .filter((t) => { const at = Date.parse(t.open); return at >= since && at < until; })
        .sort((a, b) => Date.parse(b.open) - Date.parse(a.open));
      if (state.tooManyAbove != null && inWindow.length > state.tooManyAbove) { json(400, { message: "Too many results. Please reduce the date range and try again." }); return; }
      const slice = inWindow.slice(offset, offset + state.pageSize);
      let next: string | null = null;
      if (offset + state.pageSize < inWindow.length) {
        const id = `p${++seq}`;
        pages.set(id, { since, until, offset: offset + state.pageSize });
        next = `${apiBaseFor(state.workspace)}/tickets/list/page/${id}`;
      }
      // Only the ticket header, as the docs say: no transactions in the list. The docs' example puts the tickets under
      // an unnamed key; the last page has an empty paging object.
      const header = slice.map((t) => ({ id: t.id, open: t.open, state: t.state, primaryProtocolType: t.primaryProtocolType }));
      if (state.bareList) { json(200, header); return; }
      json(200, { "": header, paging: next ? { next } : {} });
    };

    if (path === "tickets/list") {
      const since = parseGlassixDate(u.searchParams.get("since"));
      const until = parseGlassixDate(u.searchParams.get("until"));
      if (!Number.isFinite(since) || !Number.isFinite(until)) { json(400, { message: "since and until dates are required and should be in a dd/mm/yyyy hh:mm:ss:ff UTC format" }); return; }
      // "The max time frame allowed is one calendar month": until may be at most since plus one calendar month.
      if (until > oneMonthAfter(since)) { json(400, { message: "since and until dates cannot be more than 1 month apart" }); return; }
      listPage(since, until, 0);
      return;
    }
    if (path.startsWith("tickets/list/page/")) {
      // One-shot: every link issued so far dies; links issued after (a fresh listing) work.
      if (state.expirePages) { pages.clear(); state.expirePages = false; }
      const p = pages.get(parts[parts.length - 1]!);
      if (!p) { json(400, { message: "Invalid or expired page" }); return; }
      listPage(p.since, p.until, p.offset);
      return;
    }
    if (path.startsWith("tickets/get/")) {
      const t = state.tickets.find((x) => String(x.id) === parts[parts.length - 1]);
      if (!t) { json(404, { error: "not found" }); return; }
      json(200, t);
      return;
    }
    json(404, { error: "unknown path" });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  function apiBaseFor(ws: string) { return `${url}/${ws}/api/v1.2`; }
  return {
    url,
    apiBase: `${url}/{workspace}/api/v1.2`,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A ticket in Glassix's documented shape (get-ticket.md example, 2026-12-09). */
export function mockTicket(input: {
  id: number;
  open: string;
  protocol?: string;
  customer: { identifier: string; name?: string; contactId?: string };
  agent?: { name: string; userName: string };
  owner?: string;
  tags?: string[];
  transactions: Array<{ id: number; at: string; from: "client" | "agent"; type?: string; text?: string; html?: string; attachments?: Array<{ uri: string; type: "Image" | "Video" | "Audio" | "Document" | "File"; originalFileName?: string }> }>;
}): Record<string, any> {
  const agent = input.agent ?? { name: "Dana Agent", userName: "dana@acme.test" };
  return {
    id: input.id,
    open: input.open,
    state: "Closed",
    primaryProtocolType: input.protocol ?? "WhatsApp",
    owner: input.owner ? { id: "497f6eca-6276-4993-bfeb-53cbbbba6f08", UserName: input.owner, fullName: "Owner", type: "AGENT" } : null,
    tags: input.tags ?? [],
    participants: [
      client(input),
      agentOf(input, agent),
    ],
    transactions: [
      { guidTransactionId: mockGuid(900000 + input.id), dateTime: input.open, type: "TicketOpened", fromProtocolType: input.protocol ?? "WhatsApp", attachments: [] },
      ...input.transactions.map((t) => ({
        guidTransactionId: mockGuid(t.id),
        dateTime: t.at,
        fromProtocolType: input.protocol ?? "WhatsApp",
        type: t.type ?? "Message",
        text: t.text ?? "",
        html: t.html ?? "",
        status: "Read",
        fromParticipant: t.from === "client" ? client(input) : agentOf(input, agent),
        attachments: (t.attachments ?? []).map((a, i) => ({ id: t.id * 10 + i, type: a.type, fileIdentifier: `f${t.id}-${i}`, originalFileName: a.originalFileName ?? "", thumbnails: [], uri: a.uri })),
      })),
    ],
  };
}

function client(input: { id: number; protocol?: string; customer: { identifier: string; name?: string; contactId?: string } }) {
  return { id: 1, name: input.customer.name ?? "", displayName: "", protocolType: input.protocol ?? "WhatsApp", subProtocolType: "Undefined", isActive: true, isDeleted: false, identifier: input.customer.identifier, type: "Client", contactId: input.customer.contactId ?? `c-${input.id}`, userName: "" };
}

function agentOf(input: { protocol?: string }, agent: { name: string; userName: string }) {
  return { id: 2, name: agent.name, displayName: agent.name, protocolType: input.protocol ?? "WhatsApp", subProtocolType: "Undefined", isActive: true, isDeleted: false, identifier: "", type: "User", userName: agent.userName };
}
