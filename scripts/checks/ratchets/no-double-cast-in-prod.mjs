import { stripCommentsAndStrings } from "../source-text.mjs";

export const message =
  "Avoid `as unknown as` in production code: it bypasses Biome's noExplicitAny ban. Narrow with a type guard, refine the callee's parameter type, or isolate an unavoidable third-party boundary cast in one typed helper.";

export const include = ["{apps,packages}/**/*.{ts,tsx,mts,cts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "packages/testkit/**",
  "apps/exact/**",
  "apps/web/e2e/**",
];

const DOUBLE_CAST = /\bas\s+unknown\s*\)?\s*as\b/g;

export function count(text) {
  const cleaned = stripCommentsAndStrings(text);
  const lines = text.split("\n");
  const hits = [];
  for (const match of cleaned.matchAll(DOUBLE_CAST)) {
    const line = cleaned.slice(0, match.index).split("\n").length;
    hits.push({ line, text: (lines[line - 1] ?? "").trim() });
  }
  return hits;
}
