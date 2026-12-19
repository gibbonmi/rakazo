#!/usr/bin/env node
// Counts the words a person can read on the first-change path: every catalog message whose
// source is one of the path's files, split into words shown on screen and words only a screen
// reader gets. Run `pnpm --filter @rakazo/web exec lingui extract-template` first so the template
// matches the source, then `node scripts/first-change/path-words.mjs`.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_CATALOG = "packages/i18n/locales/messages.pot";
const DEFAULT_PREFIXES = ["apps/web/src/pages/projects/"];

export function parseCatalog(text) {
  const messages = [];
  for (const block of text.split(/\n\n+/)) {
    const origins = [...block.matchAll(/^#: (.+)$/gm)].flatMap((match) => match[1].split(/\s+/));
    const id = /^msgid ((?:".*"\n?)+)/m.exec(block);
    if (!id || origins.length === 0) continue;
    const msgid = id[1]
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .join("");
    if (msgid) messages.push({ msgid, origins });
  }
  return messages;
}

/** The text a reader sees: no placeholders, no tags, and one branch of a plural. */
export function readableText(msgid) {
  let text = msgid;
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(
      /\{\w+, (?:plural|select)(?:Ordinal)?, (?:[^{}]|\{[^{}]*\})*\}/g,
      (plural) => {
        const branches = [...plural.matchAll(/(\w+|=\d+) \{([^{}]*)\}/g)];
        return (branches.find(([, key]) => key === "other") ?? branches.at(-1))?.[2] ?? "";
      },
    );
  }
  return text
    .replace(/<\/?\d+\/?>/g, " ")
    .replace(/\{[^{}]*\}/g, " ")
    .replace(/#/g, " ")
    .replace(/\\n/g, " ");
}

export function countWords(msgid) {
  return readableText(msgid)
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** Messages a sighted reader never sees: used only as an accessible name in the source. */
export function accessibleNameOnly(msgid, sources) {
  const literal = msgid
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\{\w+\\\}/g, "\\$\\{[^}]+\\}");
  const anyUse = new RegExp(`(?:t\`${literal}\`|<Trans>\\s*${literal}\\s*</Trans>)`, "g");
  const nameUse = new RegExp(`aria-label=\\{t\`${literal}\`\\}`, "g");
  let uses = 0;
  let names = 0;
  for (const source of sources) {
    uses += source.match(anyUse)?.length ?? 0;
    names += source.match(nameUse)?.length ?? 0;
  }
  return names > 0 && names === uses;
}

export function pathWords({ catalogText, prefixes, readSource }) {
  const onPath = (origin) => prefixes.some((prefix) => origin.startsWith(prefix));
  const rows = parseCatalog(catalogText)
    .filter((message) => message.origins.some(onPath))
    .map((message) => {
      const files = message.origins.filter(onPath);
      return {
        msgid: message.msgid,
        files,
        words: countWords(message.msgid),
        accessibleNameOnly: accessibleNameOnly(message.msgid, files.map(readSource)),
      };
    });
  const sum = (list) => list.reduce((total, row) => total + row.words, 0);
  const shown = rows.filter((row) => !row.accessibleNameOnly);
  const byFile = {};
  for (const row of shown) {
    for (const file of row.files) byFile[file] = (byFile[file] ?? 0) + row.words;
  }
  return {
    messages: rows.length,
    words: sum(rows),
    shownMessages: shown.length,
    shownWords: sum(shown),
    accessibleNameWords: sum(rows) - sum(shown),
    byFile,
    rows,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (flag) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
  const catalog = value("--catalog")[0] ?? DEFAULT_CATALOG;
  const prefixes = value("--prefix").length ? value("--prefix") : DEFAULT_PREFIXES;
  const result = pathWords({
    catalogText: readFileSync(path.resolve(root, catalog), "utf8"),
    prefixes,
    readSource: (file) => readFileSync(path.resolve(root, file), "utf8"),
  });
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`catalog   ${catalog}`);
    console.log(`path      ${prefixes.join(", ")}`);
    console.log(`messages  ${result.messages} (${result.shownMessages} shown on screen)`);
    console.log(`words     ${result.words} (${result.shownWords} shown on screen)`);
    for (const [file, words] of Object.entries(result.byFile).sort((a, b) => b[1] - a[1]))
      console.log(`  ${String(words).padStart(5)}  ${file}`);
  }
}
