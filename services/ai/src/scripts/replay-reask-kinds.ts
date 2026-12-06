/**
 * The re-ask reasons by kind (2026-11-28: the report printed only the final draft's reasons, so which check re-asks
 * most, and which one the re-ask does not fix, could not be told). First match wins; "other" keeps the rest.
 */
export const STYLE_BUCKETS: Array<[string, RegExp]> = [
  // The claim check's own reasons (2026-11-28: most re-asks were these, not style).
  ["undeclared", /^the reply states an? [\w ]+ it did not declare/],
  ["no-source", /names no source this turn has/],
  ["not-in-source", /is not in [A-Z]+\d+|does not say it is (?:in|out of) stock|has no number/],
  ["material", /the material the reply states is not the one/],
  ["done-action", /says something was done, and no tool did it|is backed by no action tool result|did not succeed/],
  ["count", /^counts the store's products from one search/],
  ["invented-name", /^names a product with words its data does not have/],
  ["greeting-voice", /opens a conversation with a greeting/],
  ["length", /far longer than this business writes/],
  ["gendered", /^style: (?:gendered address|mixed address|self gender)/],
  ["banned/slash/script", /^style: (?:banned phrase|slash form|foreign script)/],
  ["menu/intro/leak", /^style: (?:menu greeting|self intro|source leak)/],
  ["repeat", /repeats your previous message/],
  ["promise", /promises to search, check or come back/],
  ["options", /asks which option fits but names none/],
  ["copied-example", /copies one of the business's example replies/],
];
export function reasonBucket(reason: string): string {
  const r = String(reason ?? "");
  for (const [name, re] of STYLE_BUCKETS) if (re.test(r)) return name;
  return "other";
}
/** The first draft's reasons: the trace's firstDraft (kept on every re-ask), else the first re-asked draft's, else the final's. */
export function firstDraftReasons(tr: any): string[] {
  const d = tr?.firstDraft ?? (Array.isArray(tr?.claimsDrafts) && tr.claimsDrafts.length ? tr.claimsDrafts[0] : tr?.claims);
  return Array.isArray(d?.reasons) ? d.reasons.map(String) : [];
}
export type BucketTally = Record<string, { first: number; fixed: number; still: number; sent: number }>;
/** One turn into the tally: a bucket on the first draft, fixed (gone from the final draft) or still there. */
export function tallyBuckets(t: BucketTally, tr: any): void {
  const first = new Set(firstDraftReasons(tr).map(reasonBucket));
  const last = new Set((Array.isArray(tr?.claims?.reasons) ? tr.claims.reasons : []).map((x: string) => reasonBucket(x)));
  const hadDrafts = !!tr?.firstDraft || (Array.isArray(tr?.claimsDrafts) && tr.claimsDrafts.length > 0);
  for (const b of first) {
    const row = (t[b] ??= { first: 0, fixed: 0, still: 0, sent: 0 });
    row.first++;
    if (hadDrafts && !last.has(b)) row.fixed++; else row.still++;
    if (tr?.styleOnlySent) row.sent++;
  }
}
export function bucketTable(t: BucketTally): string[] {
  const rows = Object.entries(t).sort((a, b) => b[1].first - a[1].first);
  return ["## Re-ask reasons by kind (first draft)", "", "| kind | first drafts | fixed by the re-ask | still there | sent anyway (style only) |", "|---|---|---|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${v.first} | ${v.fixed} | ${v.still} | ${v.sent} |`)];
}
