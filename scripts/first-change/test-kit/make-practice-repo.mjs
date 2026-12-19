#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gitOutput } from "./kit-git.mjs";
import { CHECK_ENVIRONMENT, PRACTICE, shown } from "./practice-reference.mjs";

const IDENTITY = { name: "Practice Repo", email: "practice@example.com" };
const DATE = "2026-01-05T09:00:00+00:00";

const packageJson = `${JSON.stringify(
  {
    name: "report-helpers",
    version: "1.0.0",
    private: true,
    type: "module",
    scripts: {
      test: `${Object.entries(CHECK_ENVIRONMENT)
        .map(([name, value]) => `${name}=${value}`)
        .join(" ")} node --test`,
    },
  },
  null,
  2,
)}\n`;

function readme(functions) {
  const sections = functions.map((id) => {
    const { rule, describeInputs, examples, reference } = PRACTICE[id];
    const lines = examples.map(
      (args) =>
        `${id}(${args.map(shown).join(", ")}); // ${shown(reference(...structuredClone(args)))}`,
    );
    return `${rule}

It is defined for ${describeInputs}.

\`\`\`js
${lines.join("\n")}
\`\`\``;
  });
  return `# report-helpers

Small helpers for printing reports.

## Use

\`\`\`js
import { ${[...functions].sort().join(", ")} } from "./src/index.js";
\`\`\`

Each rule is defined for the inputs listed with it, and for nothing else. The rules hold in the C locale and in UTC, where \`npm test\` runs the tests.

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
    seed: "2c4e203f3c5b6ccaa89898ebc83716437dede0bd",
    faults: [
      {
        id: "formatDuration",
        stated: [125],
      },
      {
        id: "pageCount",
        stated: [20, 10],
      },
      {
        id: "plural",
        stated: [0, "file"],
      },
    ],
    files: {
      "README.md": readme(["formatDuration", "pageCount", "pageItems", "plural"]),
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
  assert.deepEqual(pageItems(["a", "b", "c", "d", "e"], 1, 2), ["a", "b"]);
  assert.deepEqual(pageItems(["a", "b", "c", "d", "e"], 3, 2), ["e"]);
});
`,
      ),
    },
  },
  B: {
    seed: "7977888bb4bca7f681a250b48688c01b337c750d",
    faults: [
      {
        id: "truncate",
        stated: ["Summary", 7],
      },
      {
        id: "initials",
        stated: ["Plato"],
      },
      {
        id: "percent",
        stated: [0, 0],
      },
    ],
    files: {
      "README.md": readme(["truncate", "initials", "percent", "total"]),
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
    seed: "df4b780a87c08eb47eb59e528326f4975cce0199",
    faults: [
      {
        id: "median",
        stated: [[4, 1, 3, 2]],
      },
      {
        id: "ordinal",
        stated: [11],
      },
      {
        id: "slugify",
        stated: ["Draft!"],
      },
    ],
    files: {
      "README.md": readme(["median", "average", "ordinal", "slugify"]),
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
  return gitOutput(cwd, args, {
    env: {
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
