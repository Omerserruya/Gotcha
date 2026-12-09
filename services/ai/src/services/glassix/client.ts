/**
 * Glassix API v1.2, read side, for moving a business's history into GOTCHA (2026-12-06).
 *
 * Built from Glassix's public docs (docs.glassix.com) only; nothing here was tried against a real workspace. What the
 * docs do not state is marked ASSUMPTION, and the mock server in __mocks__/glassix-server.ts encodes the same
 * assumptions, so the first real import settles them in one place.
 *
 *   POST /token/get {apiKey, apiSecret, userName} -> {access_token, expires_in}   3 hours, no refresh: ask again
 *   GET  /users/allusers                       the workspace's users (UserName, capital U and N, is their email)
 *   GET  /tenants/gettags                      [{name, color, isDeleted}]
 *   GET  /cannedreplies/getall                 counted for the summary only (no quick-replies home in GOTCHA yet)
 *   GET  /tickets/list?since&until             at most one calendar month per call, 100 per page, paging.next dies
 *                                              after 24h; 400 "Too many results. Please reduce the date range"
 *   GET  /tickets/get/{id}                     one ticket with its transactions (the messages and notes)
 *
 * Rate limits are per user and path (Tier 1: tickets/get 1 a minute, tickets/list 1 a minute and 3 an hour). Every
 * 429 surfaces as GlassixError("rate_limited") with the wait Glassix asked for; the import stage turns it into a
 * delayed job rather than sleeping in a worker. Tier 0 (SaaS Starter) has no API at all: ASSUMPTION, it answers 403.
 *
 * Credentials and tokens never reach a log line or an error message.
 */

export type GlassixErrorCode =
  | "auth_failed"
  | "no_api"
  | "workspace_not_found"
  | "rate_limited"
  | "not_found"
  | "link_expired"
  | "unavailable"
  | "too_many_results"
  | "bad_response";

export class GlassixError extends Error {
  constructor(
    public readonly code: GlassixErrorCode,
    public readonly status: number | null = null,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`glassix_${code}${status ? `_${status}` : ""}`);
    this.name = "GlassixError";
  }
}

export interface GlassixCredentials {
  workspace: string;
  apiKey: string;
  apiSecret: string;
  /** The Glassix user the key belongs to (an email). */
  userName: string;
}

/** A Glassix workspace is a subdomain label. Anything else could point the client at another host. */
export const GLASSIX_WORKSPACE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** The API root for a workspace. GLASSIX_API_BASE (tests only) is a template with {workspace}. */
export function glassixBaseUrl(workspace: string): string {
  if (!GLASSIX_WORKSPACE_RE.test(workspace)) throw new GlassixError("workspace_not_found");
  const template = process.env.GLASSIX_API_BASE || "https://{workspace}.glassix.com/api/v1.2";
  return template.replace("{workspace}", workspace.toLowerCase()).replace(/\/+$/, "");
}

/** Glassix's documented date format, UTC: dd/MM/yyyy HH:mm:ss:ff. ASSUMPTION: ff is hundredths. */
export function glassixDate(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}:${p(Math.floor(d.getUTCMilliseconds() / 10))}`;
}

/** Retry-After as seconds or an HTTP date; a missing or odd value means the Tier 1 minute. */
export function retryAfterMs(header: string | null, now = Date.now()): number {
  const DEFAULT = 60_000;
  if (!header) return DEFAULT;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(Math.max(secs * 1000, 1000), 3_600_000);
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.min(Math.max(at - now, 1000), 3_600_000);
  return DEFAULT;
}

export interface GlassixToken { value: string; expiresAt: number }

type FetchLike = typeof fetch;

/** full: a page of 100 or more with no paging object at all (a bare array): what is past it cannot be read. */
export interface GlassixTicketPage { tickets: Array<Record<string, any>>; next: string | null; full?: boolean }

/**
 * Glassix's 400s that a smaller window cures (get-tickets-list.md): too many tickets, or a window over one calendar
 * month (a state saved before 2026-12-09 holds 30-day windows, and one across February is over it).
 */
const TOO_MANY = /too many results|reduce the date range|more than 1 month apart/i;

export class GlassixClient {
  readonly baseUrl: string;
  private token: GlassixToken | null;
  private readonly timeoutMs: number;
  private readonly f: FetchLike;
  /** API calls made by this client, for the stage's per-job budget. */
  calls = 0;

  constructor(
    private readonly creds: GlassixCredentials,
    opts: { token?: GlassixToken | null; timeoutMs?: number; fetchImpl?: FetchLike } = {},
  ) {
    this.baseUrl = glassixBaseUrl(creds.workspace);
    this.token = opts.token ?? null;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.f = opts.fetchImpl ?? fetch;
  }

  currentToken(): GlassixToken | null { return this.token; }

  async authenticate(): Promise<GlassixToken> {
    let res: Response;
    try {
      this.calls += 1;
      res = await this.f(`${this.baseUrl}/token/get`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ apiKey: this.creds.apiKey, apiSecret: this.creds.apiSecret, userName: this.creds.userName }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err: any) {
      throw networkError(err);
    }
    if (res.status === 429) throw new GlassixError("rate_limited", 429, retryAfterMs(res.headers.get("retry-after")));
    if (res.status === 400 || res.status === 401) throw new GlassixError("auth_failed", res.status);
    if (res.status === 403) throw new GlassixError("no_api", 403);
    if (res.status === 404) throw new GlassixError("workspace_not_found", 404);
    if (!res.ok) throw new GlassixError("unavailable", res.status);
    const body: any = await res.json().catch(() => null);
    const value = body?.access_token ?? body?.accessToken;
    if (typeof value !== "string" || !value) throw new GlassixError("bad_response", res.status);
    const ttl = Number(body?.expires_in ?? body?.expiresIn ?? 10_800);
    // Renewed five minutes early: a token that dies mid-batch costs a 401 and a second call.
    this.token = { value, expiresAt: Date.now() + Math.max(60, ttl - 300) * 1000 };
    return this.token;
  }

  private async bearer(): Promise<string> {
    if (!this.token || this.token.expiresAt <= Date.now()) await this.authenticate();
    return this.token!.value;
  }

  /** One GET against the API root or an absolute link the API gave us (same origin only). */
  private async get(pathOrUrl: string, kind: "api" | "page" = "api"): Promise<any> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.baseUrl}${pathOrUrl}`;
    if (new URL(url).origin !== new URL(this.baseUrl).origin) throw new GlassixError("bad_response");
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.bearer();
      let res: Response;
      try {
        this.calls += 1;
        res = await this.f(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (err: any) {
        throw networkError(err);
      }
      if (res.status === 401 && attempt === 0) { this.token = null; continue; }
      if (res.status === 401) throw new GlassixError("auth_failed", 401);
      if (res.status === 429) throw new GlassixError("rate_limited", 429, retryAfterMs(res.headers.get("retry-after")));
      if (res.status === 403) throw new GlassixError("no_api", 403);
      if (kind === "page" && (res.status === 400 || res.status === 404 || res.status === 410)) throw new GlassixError("link_expired", res.status);
      if (res.status === 404) throw new GlassixError("not_found", 404);
      if (res.status === 400) {
        const msg = await res.text().catch(() => "");
        if (TOO_MANY.test(msg)) throw new GlassixError("too_many_results", 400);
      }
      if (!res.ok) throw new GlassixError("unavailable", res.status);
      const body = await res.json().catch(() => undefined);
      if (body === undefined) throw new GlassixError("bad_response", res.status);
      return body;
    }
    throw new GlassixError("auth_failed", 401);
  }

  async users(): Promise<Array<Record<string, any>>> { return asArray(await this.get("/users/allusers"), "users"); }
  async tags(): Promise<Array<Record<string, any>>> { return asArray(await this.get("/tenants/gettags"), "tags"); }
  async cannedReplies(): Promise<Array<Record<string, any>>> { return asArray(await this.get("/cannedreplies/getall"), "cannedReplies"); }

  async listTickets(since: Date, until: Date): Promise<GlassixTicketPage> {
    const q = new URLSearchParams({ since: glassixDate(since), until: glassixDate(until) });
    return page(await this.get(`/tickets/list?${q.toString()}`));
  }

  async nextTickets(link: string): Promise<GlassixTicketPage> { return page(await this.get(link, "page")); }

  async getTicket(id: string | number): Promise<Record<string, any>> {
    const body = await this.get(`/tickets/get/${encodeURIComponent(String(id))}`);
    const ticket = body?.ticket ?? body;
    if (!ticket || typeof ticket !== "object") throw new GlassixError("bad_response");
    return ticket;
  }

  /**
   * An attachment's bytes, read while its presigned link is alive (3 to 6 hours). No auth header: the link is the
   * credential, and our token must not travel to a storage host. https only; capped at maxBytes.
   */
  async download(uri: string, maxBytes: number): Promise<{ bytes: Buffer; contentType: string } | { skipped: "too_large" | "unavailable" | "bad_link" }> {
    let u: URL;
    try { u = new URL(uri); } catch { return { skipped: "bad_link" }; }
    const local = u.origin === new URL(this.baseUrl).origin;
    if (u.protocol !== "https:" && !local) return { skipped: "bad_link" };
    let res: Response;
    try {
      res = await this.f(u.toString(), { signal: AbortSignal.timeout(this.timeoutMs), redirect: "follow" });
    } catch {
      return { skipped: "unavailable" };
    }
    if (!res.ok || !res.body) return { skipped: "unavailable" };
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) return { skipped: "too_large" };
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = (res.body as any).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { try { await reader.cancel(); } catch { /* closed */ } return { skipped: "too_large" }; }
      chunks.push(Buffer.from(value));
    }
    return { bytes: Buffer.concat(chunks), contentType: String(res.headers.get("content-type") ?? "") };
  }
}

function networkError(err: any): GlassixError {
  const code = err?.cause?.code ?? err?.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new GlassixError("workspace_not_found");
  return new GlassixError("unavailable");
}

function asArray(body: any, key: string): Array<Record<string, any>> {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.[key])) return body[key];
  if (Array.isArray(body?.data)) return body.data;
  return [];
}

/**
 * A tickets/list page. The docs' example puts the tickets under an unnamed key ({"": [...], "paging": {"next": ...}});
 * "tickets", a bare array, or the one array property of the object are read too. The last page has an empty paging.
 */
export function page(body: any): GlassixTicketPage {
  let tickets: Array<Record<string, any>> = [];
  if (Array.isArray(body)) tickets = body;
  else if (body && typeof body === "object") {
    const arr = Array.isArray(body.tickets) ? body.tickets : Array.isArray(body[""]) ? body[""] : Object.entries(body).find(([k, v]) => k !== "paging" && Array.isArray(v))?.[1];
    tickets = Array.isArray(arr) ? arr : [];
  }
  const next = body?.paging?.next ?? body?.paging?.nextPage ?? null;
  const hasPaging = !!body && !Array.isArray(body) && typeof body.paging === "object" && body.paging !== null;
  return { tickets, next: typeof next === "string" && next ? next : null, ...(!hasPaging && tickets.length >= 100 ? { full: true } : {}) };
}
