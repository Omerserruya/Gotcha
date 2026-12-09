/**
 * The API-key connect asks the provider's own adapter (2026-12-09 dev smoke: a bad Monday token connected, because a
 * dynamic import() of the framework under tsx held an empty registry, getAdapter answered null and the throw was taken
 * for "validation unreachable", which connects).
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

vi.mock("@chatcenter/shared", async (importOriginal) => ({ ...((await importOriginal()) as any) }));

import { adapterVerdict } from "../routes/connectors-admin";
import "../services/connectors";
import { getAdapter } from "../services/connectors/integration-framework";

describe("adapterVerdict", () => {
  it("the provider's no is a refusal with its code", async () => {
    const find: any = () => ({ validate: async () => ({ ok: false, code: "CREDENTIALS_INVALID" }) });
    expect(await adapterVerdict("monday", { apiKey: "bad" }, find)).toEqual({ ok: false, error: "CREDENTIALS_INVALID" });
  });
  it("the provider's yes connects", async () => {
    const find: any = () => ({ validate: async () => ({ ok: true }) });
    expect(await adapterVerdict("monday", { apiKey: "good" }, find)).toEqual({ ok: true });
  });
  it("no adapter registered: refused, never connected", async () => {
    expect(await adapterVerdict("monday", { apiKey: "x" }, (() => null) as any)).toEqual({ ok: false, error: "CONNECTION_FAILED" });
  });
  it("a validate() that throws: refused", async () => {
    const find: any = () => ({ validate: async () => { throw new Error("boom"); } });
    expect(await adapterVerdict("baldar", { apiKey: "x" }, find)).toEqual({ ok: false, error: "CONNECTION_FAILED" });
  });
  it("the real registry, as the route sees it, holds a validator for each provider it routes here", () => {
    for (const slug of ["konimbo", "baldar", "monday"]) expect(typeof getAdapter(slug)?.validate, slug).toBe("function");
  });
  it("no route reaches the framework through a dynamic import (a second, empty registry under tsx)", () => {
    const dir = join(__dirname, "..", "routes");
    const offenders = readdirSync(dir).filter((f) => f.endsWith(".ts"))
      .filter((f) => /await import\(["'][./]*services\/connectors\/integration-framework["']\)/.test(readFileSync(join(dir, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
