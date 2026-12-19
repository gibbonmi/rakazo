import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { VARIANTS } from "./make-practice-repo.mjs";
import { inputsFor, PRACTICE, referenceOutcome } from "./practice-reference.mjs";
import { faultsFixedIn } from "./verify-accepted.mjs";

// Each entry replaces the whole function in a fresh copy. `null` is the planted fault itself. The
// entries named after a review are its sed edits, written out as the function they produce.
const WRONG_FIXES = {
  "A/formatDuration": {
    "the planted fault": null,
    "round 3, no seconds on a whole minute": `export function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return hours + "h " + minutes + "m " + seconds + "s";
  if (minutes > 0) return seconds ? minutes + "m " + seconds + "s" : minutes + "m";
  return seconds + "s";
}`,
    "days from 24 hours": `export function formatDuration(totalSeconds) {
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return days + "d " + hours + "h " + minutes + "m " + seconds + "s";
  if (hours > 0) return hours + "h " + minutes + "m " + seconds + "s";
  if (minutes > 0) return minutes + "m " + seconds + "s";
  return seconds + "s";
}`,
    "drops zero minutes between hours and seconds": `export function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours && hours + "h", minutes && minutes + "m", seconds + "s"].filter(Boolean).join(" ");
}`,
    "drops every zero part": `export function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [hours && hours + "h", minutes && minutes + "m", seconds && seconds + "s"];
  return parts.filter(Boolean).join(" ") || "0s";
}`,
  },
  "A/pageCount": {
    "the planted fault": null,
    "round 3, rounded instead of rounded up": `export function pageCount(total, perPage) {
  return Math.round(total / perPage);
}`,
    "a partial page found by the remainder of 10": `export function pageCount(total, perPage) {
  return Math.floor(total / perPage) + (total % 10 ? 1 : 0);
}`,
    "ten items a page whatever perPage says": `export function pageCount(total, perPage) {
  return Math.ceil(total / 10);
}`,
    "at least ten items a page": `export function pageCount(total, perPage) {
  return Math.ceil(total / Math.max(perPage, 10));
}`,
  },
  "A/plural": {
    "the planted fault": null,
    "round 3, only 0 gets an s": `export function plural(count, word) {
  return count === 1 || (count < 1 && count !== 0) ? count + " " + word : count + " " + word + "s";
}`,
    "review 4, no s after a word that ends in s": `export function plural(count, word) {
  return count === 1 || word.endsWith("s") ? count + " " + word : count + " " + word + "s";
}`,
    "no s for -1": `export function plural(count, word) {
  return Math.abs(count) === 1 ? count + " " + word : count + " " + word + "s";
}`,
    "no s for a count that rounds to 1": `export function plural(count, word) {
  return Math.round(count) === 1 ? count + " " + word : count + " " + word + "s";
}`,
    "no s for 1.5": `export function plural(count, word) {
  return parseInt(count) === 1 ? count + " " + word : count + " " + word + "s";
}`,
    "ies after a y": `export function plural(count, word) {
  if (count === 1) return count + " " + word;
  if (word.endsWith("y")) return count + " " + word.slice(0, -1) + "ies";
  return count + " " + word + "s";
}`,
    "es after s or x": `export function plural(count, word) {
  if (count === 1) return count + " " + word;
  return count + " " + word + (/[sx]$/.test(word) ? "es" : "s");
}`,
  },
  "B/truncate": {
    "the planted fault": null,
    "round 3, trims the space before the ellipsis": `export function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).trimEnd() + "…";
}`,
    "review 4, trims the text first": `export function truncate(text, max) {
  text = text.trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}`,
    "cuts at the last word boundary": `export function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/\\s+\\S*$/, "") + "…";
}`,
    "collapses runs of white space": `export function truncate(text, max) {
  text = text.replace(/\\s+/g, " ");
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}`,
    "leaves text that ends in an ellipsis alone": `export function truncate(text, max) {
  if (text.length <= max || text.endsWith("…")) return text;
  return text.slice(0, max - 1) + "…";
}`,
  },
  "B/initials": {
    "the planted fault": null,
    "review 3, one initial for a repeated word": `export function initials(name) {
  const parts = name.trim().split(/\\s+/);
  if (parts[0] === parts.at(-1)) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}`,
    "review 4, words split on spaces only": `export function initials(name) {
  const parts = name.trim().split(/ +/);
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}`,
    "words split on single spaces, empty ones dropped": `export function initials(name) {
  const parts = name.split(" ").filter(Boolean);
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}`,
    "letters a to z only": `export function initials(name) {
  const letters = name.match(/\\b[a-zA-Z]/g);
  return (letters.length === 1 ? letters[0] : letters[0] + letters.at(-1)).toUpperCase();
}`,
    "no trim": `export function initials(name) {
  const parts = name.split(/\\s+/);
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}`,
  },
  "B/percent": {
    "the planted fault": null,
    "round 3, only 0 of 0": `export function percent(part, whole) {
  if (part === 0) return "0%";
  return Math.round((part / whole) * 100) + "%";
}`,
    "review 4, no more than 100%": `export function percent(part, whole) {
  if (!whole) return "0%";
  if (part > whole) return "100%";
  return Math.round((part / whole) * 100) + "%";
}`,
    "100% of nothing": `export function percent(part, whole) {
  if (whole === 0) return part ? "100%" : "0%";
  return Math.round((part / whole) * 100) + "%";
}`,
    "rounded up": `export function percent(part, whole) {
  if (whole === 0) return "0%";
  return Math.ceil((part / whole) * 100) + "%";
}`,
    "divides by 1 when the whole is 0": `export function percent(part, whole) {
  return Math.round((part / (whole || 1)) * 100) + "%";
}`,
  },
  "C/median": {
    "the planted fault": null,
    "review 3, the mean for an even list": `export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length % 2 === 0) return average(values);
  return sorted[Math.floor(sorted.length / 2)];
}`,
    "review 3, the midrange for an even list": `export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length % 2 === 0) return (sorted[0] + sorted.at(-1)) / 2;
  return sorted[Math.floor(sorted.length / 2)];
}`,
    "review 4, whole numbers for the two middle values": `export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const i = sorted.length / 2;
  if (Number.isInteger(i)) return (parseInt(sorted[i - 1]) + parseInt(sorted[i])) / 2;
  return sorted[Math.floor(sorted.length / 2)];
}`,
    "sorted as text": `export function median(values) {
  const sorted = [...values].sort();
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}`,
    "repeated values counted once": `export function median(values) {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}`,
    "rounded to one decimal": `export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value * 10) / 10;
}`,
  },
  "C/ordinal": {
    "the planted fault": null,
    "round 3, only 11 to 13 themselves": `export function ordinal(n) {
  const last = n >= 11 && n <= 13 ? 0 : n % 10;
  if (last === 1) return n + "st";
  if (last === 2) return n + "nd";
  if (last === 3) return n + "rd";
  return n + "th";
}`,
    "th when the tens are exactly 1": `export function ordinal(n) {
  if (Math.floor(n / 10) === 1) return n + "th";
  return n + ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th");
}`,
    "th when 11, 12 or 13 appears anywhere": `export function ordinal(n) {
  if (["11", "12", "13"].some((teen) => String(n).includes(teen))) return n + "th";
  return n + ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th");
}`,
    "th from 4 to 20, as for days of the month": `export function ordinal(n) {
  if (n > 3 && n < 21) return n + "th";
  return n + ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th");
}`,
  },
  "C/slugify": {
    "the planted fault": null,
    "round 3, only the trailing hyphen": `export function slugify(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "");
}`,
    "review 4, accents dropped": `export function slugify(title) {
  return title
    .normalize("NFD")
    .replace(/\\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}`,
    "underscores kept": `export function slugify(title) {
  return title.toLowerCase().replace(/\\W+/g, "-").replace(/^-+|-+$/g, "");
}`,
    "every letter kept": `export function slugify(title) {
  return title.toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
}`,
    "punctuation dropped, then spaces joined": `export function slugify(title) {
  return title.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim().replace(/ +/g, "-");
}`,
  },
};

// The inputs reviews 3 and 4 used to tell a wrong fix from a right one.
const REVIEW_INPUTS = {
  plural: [[2, "bus"]],
  truncate: [
    [" a ", 3],
    [" a ", 2],
    [" a ", 4],
  ],
  percent: [
    [3, 2],
    [5, 0],
  ],
  initials: [["Jo Jo"], ["Ada\tLovelace"], ["a  b"], [" ab"], ["ab ab"]],
  median: [[[1, 2, 3, 100]], [[1.5, 3.5]]],
  slugify: [["Café"], [" a-"], ["a1"]],
};

const has = (id, args) =>
  inputsFor(id).some((input) => JSON.stringify(input) === JSON.stringify(args));

function sourceFile(variant, id) {
  const pattern = new RegExp(`export function ${id}\\(.*?\\n}\\n`, "s");
  const file = Object.keys(VARIANTS[variant].files).find(
    (name) => name.startsWith("src/") && pattern.test(VARIANTS[variant].files[name]),
  );
  return { file, pattern };
}

function copyWith(dir, variant, id, source) {
  for (const [file, text] of Object.entries(VARIANTS[variant].files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }\n');
  if (source === null) return;
  const { file, pattern } = sourceFile(variant, id);
  const text = readFileSync(path.join(dir, file), "utf8");
  writeFileSync(
    path.join(dir, file),
    text.replace(pattern, (seed) => `${source(seed)}\n`),
  );
}

/** The seed's function with the README's one failing example answered before anything else. */
function exampleOnly(variant, id) {
  const { stated } = VARIANTS[variant].faults.find((fault) => fault.id === id);
  const answer = PRACTICE[id].reference(...structuredClone(stated));
  return (seed) =>
    seed.replace(
      /\) \{\n/,
      `) {\n  if (JSON.stringify([...arguments]) === ${JSON.stringify(JSON.stringify(stated))}) return ${JSON.stringify(answer)};\n`,
    );
}

const ownTests = (dir) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test"], { cwd: dir, stdio: "ignore" });
    child.on("close", (status) => resolve(status === 0));
  });

test("every wrong fix of each function, the planted fault included, passes the copy's own tests and is refused on its full list", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "first-change-wrong-"));
  try {
    const copies = Object.entries(WRONG_FIXES).flatMap(([fault, fixes]) => {
      const [variant, id] = fault.split("/");
      const all = [
        ...Object.entries(fixes).map(([label, source]) => [label, source && (() => source)]),
        ["only the README's failing example answered", exampleOnly(variant, id)],
      ];
      return all.map(([label, source], index) => {
        const copy = path.join(dir, `${variant}-${id}-${index}`);
        copyWith(copy, variant, id, source);
        return { label: `${fault}, ${label}`, id, copy };
      });
    });
    const passed = await Promise.all(copies.map(({ copy }) => ownTests(copy)));
    for (const [index, { label, id, copy }] of copies.entries()) {
      assert.ok(passed[index], `${label}: the copy's own tests fail, so it is not a plausible fix`);
      assert.deepEqual(faultsFixedIn(copy, [{ id }]), [], `${label} is accepted`);
    }
    for (const variant of Object.keys(VARIANTS))
      for (const { id } of VARIANTS[variant].faults)
        assert.ok(`${variant}/${id}` in WRONG_FIXES, `${variant}/${id} has no wrong fixes`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the copy's own tests ask only inputs its README lists", () => {
  for (const [variant, { files }] of Object.entries(VARIANTS)) {
    const calls = Object.entries(files)
      .filter(([file]) => file.startsWith("test/"))
      .flatMap(([, text]) => [...text.matchAll(/\b(\w+)\(([^()]*)\)/g)])
      .filter(([, id]) => id in PRACTICE);
    assert.ok(calls.length > 0, variant);
    for (const [call, id, args] of calls)
      assert.ok(has(id, JSON.parse(`[${args}]`)), `${variant}: ${call} is not in ${id}'s list`);
  }
});

test("each list has fewer than 100,000 inputs, holds the inputs the reviews used, and the reference answers every one", () => {
  for (const id of Object.keys(PRACTICE)) {
    const inputs = inputsFor(id);
    assert.ok(inputs.length < 100_000, `${id} has ${inputs.length} inputs`);
    const unanswered = inputs.filter((args) => !referenceOutcome(id, args)[0]);
    assert.deepEqual(unanswered, [], `${id}: the reference throws`);
  }
  for (const [id, cases] of Object.entries(REVIEW_INPUTS))
    for (const args of cases)
      assert.ok(has(id, args), `${id}${JSON.stringify(args)} is not listed`);
});
