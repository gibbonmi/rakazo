#!/usr/bin/env node
// Variants A, B and C plant different faults, so a fix cannot be repeated from memory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const IDENTITY = { name: "Practice Repo", email: "practice@example.com" };
const DATE = "2026-01-05T09:00:00+00:00";

const packageJson = `${JSON.stringify(
  {
    name: "report-helpers",
    version: "1.0.0",
    private: true,
    type: "module",
    scripts: { test: "node --test" },
  },
  null,
  2,
)}\n`;

function readme(exports, functions) {
  const sections = functions.map(
    ([rule, examples]) => `${rule}

\`\`\`js
${examples.join("\n")}
\`\`\``,
  );
  return `# report-helpers

Small helpers for printing reports.

## Use

\`\`\`js
import { ${exports.join(", ")} } from "./src/index.js";
\`\`\`

${sections.join("\n\n")}

## Test

The library has no dependencies. Run its tests with \`npm test\`.
`;
}

function testFile(names, body) {
  return `import assert from "node:assert/strict";
import { test } from "node:test";
import { ${names.join(", ")} } from "../src/index.js";
${body}`;
}

export const VARIANTS = {
  A: {
    seed: "6c3c2c9a05e8a3c271ed3cc7754298634c4cac5f",
    faults: [
      {
        id: "formatDuration",
        stated: [[125], "2m 5s"],
      },
      {
        id: "pageCount",
        stated: [[20, 10], 2],
      },
      {
        id: "plural",
        stated: [[0, "file"], "0 files"],
      },
    ],
    files: {
      "README.md": readme(
        ["formatDuration", "pageCount", "pageItems", "plural"],
        [
          [
            "`formatDuration(seconds)` returns the time in whole hours, minutes and seconds, each number followed by its unit: h, m or s. It leaves out the hours when they are zero, and the minutes too when the hours and the minutes are both zero.",
            [
              'formatDuration(45); // "45s"',
              'formatDuration(125); // "2m 5s"',
              'formatDuration(3723); // "1h 2m 3s"',
            ],
          ],
          [
            "`pageCount(total, perPage)` returns how many pages it takes to show `total` items with at most `perPage` items on each page.",
            ["pageCount(20, 10); // 2", "pageCount(25, 10); // 3"],
          ],
          [
            "`pageItems(items, page, perPage)` returns the items on page number `page`, counting from 1, with `perPage` items on each page.",
            ['pageItems(["a", "b", "c", "d", "e"], 3, 2); // ["e"]'],
          ],
          [
            "`plural(count, word)` returns the count, a space and the word, with an s added to the word unless the count is exactly 1.",
            [
              'plural(0, "file"); // "0 files"',
              'plural(1, "file"); // "1 file"',
              'plural(2, "file"); // "2 files"',
            ],
          ],
        ],
      ),
      "src/index.js": `export { formatDuration, plural } from "./format.js";
export { pageCount, pageItems } from "./pages.js";
`,
      "src/format.js": `export function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return \`\${hours}h \${minutes}m \${seconds}s\`;
  if (minutes > 0) return \`\${minutes}m \${seconds}\`;
  return \`\${seconds}s\`;
}

export function plural(count, word) {
  return count <= 1 ? \`\${count} \${word}\` : \`\${count} \${word}s\`;
}
`,
      "src/pages.js": `export function pageCount(total, perPage) {
  return Math.floor(total / perPage) + 1;
}

export function pageItems(items, page, perPage) {
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
}
`,
      "test/format.test.js": testFile(
        ["formatDuration", "plural"],
        `
test("seconds under a minute", () => {
  assert.equal(formatDuration(45), "45s");
});

test("hours, minutes and seconds", () => {
  assert.equal(formatDuration(3723), "1h 2m 3s");
});

test("plural words", () => {
  assert.equal(plural(1, "file"), "1 file");
  assert.equal(plural(2, "file"), "2 files");
});
`,
      ),
      "test/pages.test.js": testFile(
        ["pageCount", "pageItems"],
        `
test("a partial last page counts as a page", () => {
  assert.equal(pageCount(25, 10), 3);
  assert.equal(pageCount(5, 10), 1);
});

test("the items on a page", () => {
  const items = ["a", "b", "c", "d", "e"];
  assert.deepEqual(pageItems(items, 1, 2), ["a", "b"]);
  assert.deepEqual(pageItems(items, 3, 2), ["e"]);
});
`,
      ),
    },
  },
  B: {
    seed: "104a7d324c0482a8f46d0e606366e4c382883117",
    faults: [
      {
        id: "truncate",
        stated: [["Summary", 7], "Summary"],
      },
      {
        id: "initials",
        stated: [["Plato"], "P"],
      },
      {
        id: "percent",
        stated: [[0, 0], "0%"],
      },
    ],
    files: {
      "README.md": readme(
        ["initials", "percent", "total", "truncate"],
        [
          [
            '`truncate(text, max)` returns the text as it is when it has at most `max` characters, and otherwise its first `max - 1` characters followed by "…".',
            [
              'truncate("Quarterly report", 10); // "Quarterly…"',
              'truncate("Summary", 7); // "Summary"',
              'truncate("Notes", 10); // "Notes"',
            ],
          ],
          [
            "`initials(name)` returns the first letters of the first and the last word of the name, in upper case, and only one letter when the name is one word.",
            [
              'initials("Ada Lovelace"); // "AL"',
              'initials("grace brewster hopper"); // "GH"',
              'initials("Plato"); // "P"',
            ],
          ],
          [
            '`percent(part, whole)` returns `part` as a share of `whole`, rounded to a whole percent and followed by %. When `whole` is 0, it returns "0%".',
            ['percent(0, 0); // "0%"', 'percent(1, 4); // "25%"', 'percent(2, 3); // "67%"'],
          ],
          [
            "`total(values)` returns the sum of the values, and 0 for an empty list.",
            ["total([2, 3, 5]); // 10"],
          ],
        ],
      ),
      "src/index.js": `export { initials, truncate } from "./text.js";
export { percent, total } from "./numbers.js";
`,
      "src/text.js": `export function truncate(text, max) {
  if (text.length < max) return text;
  return \`\${text.slice(0, max - 1)}…\`;
}

export function initials(name) {
  const parts = name.trim().split(/\\s+/);
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
`,
      "src/numbers.js": `export function percent(part, whole) {
  return \`\${Math.round((part / whole) * 100)}%\`;
}

export function total(values) {
  return values.reduce((sum, value) => sum + value, 0);
}
`,
      "test/text.test.js": testFile(
        ["initials", "truncate"],
        `
test("long text is cut to the limit", () => {
  assert.equal(truncate("Quarterly report", 10), "Quarterly…");
});

test("short text is kept", () => {
  assert.equal(truncate("Notes", 10), "Notes");
});

test("initials of the first and last name", () => {
  assert.equal(initials("Ada Lovelace"), "AL");
  assert.equal(initials("grace brewster hopper"), "GH");
});
`,
      ),
      "test/numbers.test.js": testFile(
        ["percent", "total"],
        `
test("a share as a whole percent", () => {
  assert.equal(percent(1, 4), "25%");
  assert.equal(percent(2, 3), "67%");
});

test("the sum of a list", () => {
  assert.equal(total([2, 3, 5]), 10);
});
`,
      ),
    },
  },
  C: {
    seed: "759b99fc03752e34c5bc42d5ed0e00f2424e41b6",
    faults: [
      {
        id: "median",
        stated: [[[4, 1, 3, 2]], 2.5],
      },
      {
        id: "ordinal",
        stated: [[11], "11th"],
      },
      {
        id: "slugify",
        stated: [["Draft!"], "draft"],
      },
    ],
    files: {
      "README.md": readme(
        ["average", "median", "ordinal", "slugify"],
        [
          [
            "`median(values)` returns the middle value of the values in sorted order, and the mean of the two middle values when there is an even number of values.",
            ["median([3, 1, 2]); // 2", "median([4, 1, 3, 2]); // 2.5", "median([7]); // 7"],
          ],
          [
            "`average(values)` returns the sum of the values divided by how many values there are.",
            ["average([2, 4, 9]); // 5"],
          ],
          [
            "`ordinal(n)` returns `n` followed by its English suffix: th when `n` ends in 11, 12 or 13; otherwise st, nd or rd when it ends in 1, 2 or 3; and th for every other `n`.",
            [
              'ordinal(1); // "1st"',
              'ordinal(22); // "22nd"',
              'ordinal(11); // "11th"',
              'ordinal(4); // "4th"',
            ],
          ],
          [
            "`slugify(title)` returns the title in lower case, with each run of characters other than a to z and 0 to 9 replaced by one hyphen, and no hyphen at the start or the end.",
            [
              'slugify("Draft!"); // "draft"',
              'slugify("Release notes"); // "release-notes"',
              'slugify("Q3: Sales & Costs"); // "q3-sales-costs"',
            ],
          ],
        ],
      ),
      "src/index.js": `export { average, median } from "./stats.js";
export { ordinal, slugify } from "./words.js";
`,
      "src/stats.js": `export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
`,
      "src/words.js": `export function ordinal(n) {
  const last = n % 10;
  if (last === 1) return \`\${n}st\`;
  if (last === 2) return \`\${n}nd\`;
  if (last === 3) return \`\${n}rd\`;
  return \`\${n}th\`;
}

export function slugify(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}
`,
      "test/stats.test.js": testFile(
        ["average", "median"],
        `
test("the middle value of an odd-length list", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([7]), 7);
});

test("the mean of a list", () => {
  assert.equal(average([2, 4, 9]), 5);
});
`,
      ),
      "test/words.test.js": testFile(
        ["ordinal", "slugify"],
        `
test("ordinal suffixes", () => {
  assert.equal(ordinal(1), "1st");
  assert.equal(ordinal(2), "2nd");
  assert.equal(ordinal(3), "3rd");
  assert.equal(ordinal(4), "4th");
  assert.equal(ordinal(22), "22nd");
});

test("titles become lower-case slugs", () => {
  assert.equal(slugify("Release notes"), "release-notes");
  assert.equal(slugify("Q3: Sales & Costs"), "q3-sales-costs");
});
`,
      ),
    },
  },
};

const COMMON_FILES = { ".gitignore": "node_modules/\n", "package.json": packageJson };

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: IDENTITY.name,
      GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_AUTHOR_DATE: DATE,
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
      GIT_COMMITTER_DATE: DATE,
    },
  }).trim();
}

export function makePracticeRepo(name, target) {
  const variant = VARIANTS[name];
  if (!variant) throw new Error(`The variant must be one of ${Object.keys(VARIANTS).join(", ")}.`);
  if (existsSync(target)) throw new Error(`${target} already exists. Give a new directory.`);
  for (const [file, text] of Object.entries({ ...COMMON_FILES, ...variant.files })) {
    mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    writeFileSync(path.join(target, file), text, { mode: 0o644 });
  }
  git(target, "init", "--quiet", "--initial-branch=main", "--object-format=sha1");
  git(target, "add", "--all");
  git(target, "commit", "--quiet", "--no-verify", "-m", "Start report-helpers");
  // A participant's commits carry this placeholder, never the identity of the machine's owner.
  git(target, "config", "user.name", "Participant");
  git(target, "config", "user.email", "participant@example.com");
  return git(target, "rev-parse", "HEAD");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [name, target, ...extra] = process.argv.slice(2);
  if (!VARIANTS[name] || !target || extra.length) {
    process.stderr.write("Usage: make-practice-repo.mjs <A|B|C> <new-directory>\n");
    process.exit(2);
  }
  try {
    const commit = makePracticeRepo(name, path.resolve(target));
    process.stdout.write(`Practice repository ${name} ready at ${path.resolve(target)}\n`);
    process.stdout.write(`Seed commit: ${commit}\n`);
    if (commit !== VARIANTS[name].seed) {
      process.stderr.write(
        `Expected seed ${VARIANTS[name].seed}. This copy differs from the others: do not use it.\n`,
      );
      process.exit(1);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
}
