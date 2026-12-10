/**
 * Every script tag our widget files inject is told it is UTF-8 (09.12). The gateway serves
 * /widget/*.js with no charset, so a store page still in windows-1255 would read our Hebrew as
 * that: the rig drew the nudge's words as mojibake on a page without one.
 *
 * It reads the source files the gateway serves (not the hashed copies, made at release), and
 * checks each injection site, so a new one cannot be added without the line.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_DIR = path.resolve(__dirname, "../../../../public/widget");
const SOURCES = fs
  .readdirSync(WIDGET_DIR)
  .filter((name) => name.endsWith(".js") && !/\.[0-9a-f]{12}\.js$/.test(name));

describe("★★ every injected script tag says UTF-8", () => {
  it("reads the served sources, not the hashed copies", () => {
    expect(SOURCES).toEqual(
      expect.arrayContaining([
        "chatcenter-widget.js",
        "gotcha-shopify-bootstrap.js",
        "gotcha-shopify-chat.js",
        "gotcha-site.js",
      ]),
    );
  });

  it.each(SOURCES)("%s: each createElement(\"script\") sets charset utf-8 next", (name) => {
    const lines = fs.readFileSync(path.join(WIDGET_DIR, name), "utf8").split("\n");
    const sites = lines.flatMap((line, i) => (/createElement\(\s*["']script["']\s*\)/.test(line) ? [i] : []));
    for (const i of sites) {
      const next = lines.slice(i + 1, i + 5).join("\n");
      expect(next, `${name}:${i + 1}`).toMatch(/\.charset\s*=\s*["']utf-8["']/);
    }
  });

  it("the four known sites are found (a guard that sees none passes nothing)", () => {
    const count = SOURCES.reduce(
      (n, name) =>
        n + (fs.readFileSync(path.join(WIDGET_DIR, name), "utf8").match(/createElement\(\s*["']script["']\s*\)/g) ?? []).length,
      0,
    );
    expect(count).toBeGreaterThanOrEqual(4);
  });
});
