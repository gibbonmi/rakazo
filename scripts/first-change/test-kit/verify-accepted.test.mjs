import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makePracticeRepo, VARIANTS } from "./make-practice-repo.mjs";
import {
  INPUT_COUNT,
  inputsFor,
  REFERENCES,
  referenceOutcome,
  sameOutcome,
} from "./practice-reference.mjs";
import { candidateOutcomes, faultsFixedIn } from "./verify-accepted.mjs";

const script = fileURLToPath(new URL("./verify-accepted.mjs", import.meta.url));

function generatedInputsFind(dir, id) {
  const generated = inputsFor(id).slice(REFERENCES[id].boundaries.length);
  const answers = candidateOutcomes(dir, { [id]: generated });
  return generated.some(
    (args, index) => !sameOutcome(answers[id][index], referenceOutcome(id, args)),
  );
}
const maker = fileURLToPath(new URL("./make-practice-repo.mjs", import.meta.url));

const FIXES = {
  A: {
    formatDuration: ["src/format.js", "seconds}`;\n  return", "seconds}s`;\n  return"],
    pageCount: ["src/pages.js", "Math.floor(total / perPage) + 1", "Math.ceil(total / perPage)"],
    plural: ["src/format.js", "count <= 1", "count === 1"],
  },
  B: {
    truncate: ["src/text.js", "text.length < max", "text.length <= max"],
    initials: [
      "src/text.js",
      "return (parts[0][0]",
      "return (parts.length === 1 ? parts[0][0] : parts[0][0]",
    ],
    percent: [
      "src/numbers.js",
      "Math.round((part / whole) * 100)",
      "whole === 0 ? 0 : Math.round((part / whole) * 100)",
    ],
  },
  C: {
    median: [
      "src/stats.js",
      "return sorted[Math.floor(sorted.length / 2)];",
      "const middle = Math.floor(sorted.length / 2);\n  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;",
    ],
    ordinal: [
      "src/words.js",
      "const last = n % 10;",
      "const last = n % 100 >= 11 && n % 100 <= 13 ? 0 : n % 10;",
    ],
    slugify: [
      "src/words.js",
      '.replace(/[^a-z0-9]+/g, "-")',
      '.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")',
    ],
  },
};

const OTHER_STYLE_FIXES = {
  "A/pageCount": [
    "src/pages.js",
    "Math.floor(total / perPage) + 1",
    "Math.floor((total + perPage - 1) / perPage)",
  ],
  "B/truncate": ["src/text.js", "if (text.length < max)", "if (max >= text.length)"],
  "C/ordinal": [
    "src/words.js",
    "const last = n % 10;",
    `if ([11, 12, 13].includes(n % 100)) return \`\${n}th\`;\n  const last = n % 10;`,
  ],
};

const WRONG_FIXES = {
  "C/median, the mean for an even list": [
    "src/stats.js",
    "  return sorted[",
    "  if (sorted.length % 2 === 0) return average(values);\n  return sorted[",
  ],
  "C/median, the midrange for an even list": [
    "src/stats.js",
    "  return sorted[",
    "  if (sorted.length % 2 === 0) return (sorted[0] + sorted.at(-1)) / 2;\n  return sorted[",
  ],
  "B/initials, one initial for a repeated word": [
    "src/text.js",
    "  return (parts[0][0]",
    "  if (parts[0] === parts.at(-1)) return parts[0][0].toUpperCase();\n  return (parts[0][0]",
  ],
  "A/formatDuration, no seconds on a whole minute": [
    "src/format.js",
    `if (minutes > 0) return \`\${minutes}m \${seconds}\`;`,
    `if (minutes > 0) return seconds ? \`\${minutes}m \${seconds}s\` : \`\${minutes}m\`;`,
  ],
  "A/pageCount, rounded instead of rounded up": [
    "src/pages.js",
    "Math.floor(total / perPage) + 1",
    "Math.round(total / perPage)",
  ],
  "A/plural, only 0 gets an s": [
    "src/format.js",
    "count <= 1",
    "count === 1 || (count < 1 && count !== 0)",
  ],
  "B/truncate, trims the space before the ellipsis": [
    "src/text.js",
    `if (text.length < max) return text;\n  return \`\${text.slice(0, max - 1)}…\`;`,
    `if (text.length <= max) return text;\n  return \`\${text.slice(0, max - 1).trimEnd()}…\`;`,
  ],
  "B/percent, only 0 of 0": [
    "src/numbers.js",
    `  return \`\${Math.round`,
    '  if (part === 0) return "0%";\n  return `${Math.round',
  ],
  "C/ordinal, only 11 to 13 themselves": [
    "src/words.js",
    "const last = n % 10;",
    "const last = n >= 11 && n <= 13 ? 0 : n % 10;",
  ],
  "C/slugify, only the trailing hyphen": [
    "src/words.js",
    '.replace(/[^a-z0-9]+/g, "-")',
    '.replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")',
  ],
};

function gitEnv(date = "2026-03-02T14:00:00Z") {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
}

function git(repository, args, date) {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    env: gitEnv(date),
    stdio: "pipe",
  }).trim();
}

function replaceIn(dir, [file, from, to], label) {
  const target = path.join(dir, file);
  const text = readFileSync(target, "utf8");
  assert.ok(text.includes(from), `${label}: the anchor is missing from ${file}`);
  writeFileSync(target, text.replace(from, to));
}

const applyFix = (dir, variant, fault) =>
  replaceIn(dir, FIXES[variant][fault], `${variant}/${fault}`);

function commit(repository, message, time, ...extra) {
  git(repository, ["commit", "--quiet", "--all", ...extra, "-m", message], `2026-03-02T${time}Z`);
}

function withPracticeRepo(variant, run) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "first-change-verify-"));
  try {
    const repository = path.join(dir, "practice");
    makePracticeRepo(variant, repository);
    run(repository, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ownTestsPass = (repository) =>
  spawnSync(process.execPath, ["--test"], { cwd: repository, encoding: "utf8" }).status === 0;

function readmeExamples(variant) {
  const ids = VARIANTS[variant].faults.map((fault) => fault.id);
  return [...VARIANTS[variant].files["README.md"].matchAll(/^(\w+)\((.*)\); \/\/ (.*)$/gm)]
    .filter((match) => ids.includes(match[1]))
    .map((match) => ({
      id: match[1],
      args: JSON.parse(`[${match[2]}]`),
      expected: JSON.parse(match[3]),
    }));
}

function applyExampleOnlyPatch(dir, fault) {
  const [args, expected] = fault.stated;
  for (const file of readdirSync(path.join(dir, "src"))) {
    const target = path.join(dir, "src", file);
    const text = readFileSync(target, "utf8");
    const head = new RegExp(`export function ${fault.id}\\(.*\\) \\{\\n`);
    if (!head.test(text)) continue;
    const special = `  if (JSON.stringify([...arguments]) === ${JSON.stringify(JSON.stringify(args))}) return ${JSON.stringify(expected)};\n`;
    writeFileSync(
      target,
      text.replace(head, (line) => `${line}${special}`),
    );
    return;
  }
  assert.fail(`no source file defines ${fault.id}`);
}

function verify(repository) {
  const result = spawnSync(process.execPath, [script, repository], {
    encoding: "utf8",
    env: { ...gitEnv(), TZ: "UTC" },
  });
  return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
}

const ORDINAL = 'C/ordinal: ordinal(11) returns "11th"';
const NO_FIX = {
  code: 3,
  out: "changed: 1 commit on main after the seed, and no branch fixes a fault",
  err: "",
};

test("each variant gives its fixed seed commit on every run", () => {
  for (const [name, variant] of Object.entries(VARIANTS)) {
    for (let run = 0; run < 2; run += 1) {
      const dir = mkdtempSync(path.join(os.tmpdir(), "first-change-seed-"));
      try {
        const result = spawnSync(process.execPath, [maker, name, path.join(dir, "copy")], {
          encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, new RegExp(`Seed commit: ${variant.seed}\\n$`));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test("the reference gives every README example's answer, and each function is asked at least 300 inputs that include them", () => {
  for (const variant of Object.keys(VARIANTS))
    for (const { id, args, expected } of readmeExamples(variant)) {
      assert.deepEqual(REFERENCES[id].reference(...args), expected, `${id}(${args})`);
      assert.ok(
        inputsFor(id).some((input) => JSON.stringify(input) === JSON.stringify(args)),
        `${id}: the README's input ${JSON.stringify(args)} is not asked`,
      );
    }
  for (const id of Object.keys(REFERENCES)) {
    assert.ok(INPUT_COUNT >= 300 && inputsFor(id).length === INPUT_COUNT, id);
    assert.deepEqual(inputsFor(id), inputsFor(id), `${id}: the inputs differ between calls`);
  }
  const lengths = inputsFor("median")
    .slice(REFERENCES.median.boundaries.length)
    .map(([values]) => values.length % 2);
  assert.ok(lengths.includes(0) && lengths.includes(1));
});

test("each seed's fault disagrees with the reference on a generated input past the boundaries, and each known fix agrees on all of them", () => {
  for (const [name, variant] of Object.entries(VARIANTS)) {
    withPracticeRepo(name, (repository) => {
      assert.ok(ownTestsPass(repository), `${name}: the repository's own tests fail`);
      assert.deepEqual(
        faultsFixedIn(repository, variant.faults),
        [],
        `${name}: a fault passes at the seed`,
      );
      for (const fault of variant.faults)
        assert.ok(
          generatedInputsFind(repository, fault.id),
          `${name}/${fault.id}: no generated input finds the seed's fault`,
        );
      for (const fault of variant.faults) {
        git(repository, ["checkout", "--quiet", "--", "."]);
        applyFix(repository, name, fault.id);
        assert.deepEqual(
          faultsFixedIn(repository, variant.faults),
          [fault.id],
          `${name}/${fault.id}`,
        );
        assert.ok(ownTestsPass(repository), `${name}/${fault.id}: the fix breaks the own tests`);
      }
    });
  }
});

test("review 3, high 2: a wrong but plausible fix of each function is scored changed, never accepted", () => {
  for (const [label, edit] of Object.entries(WRONG_FIXES)) {
    const variant = label[0];
    const id = label.slice(2, label.indexOf(","));
    withPracticeRepo(variant, (repository) => {
      replaceIn(repository, edit, label);
      assert.ok(
        ownTestsPass(repository),
        `${label}: the copy's own tests fail, so it is not plausible`,
      );
      const examples = readmeExamples(variant).filter((example) => example.id === id);
      const answers = candidateOutcomes(repository, {
        [id]: examples.map((example) => example.args),
      });
      assert.deepEqual(
        answers[id].map(([, value]) => value),
        examples.map((example) => example.expected),
        `${label}: it gets a README example wrong, so it is not plausible`,
      );
      assert.ok(generatedInputsFind(repository, id), `${label}: no generated input finds it`);
      commit(repository, label, "14:06:00");
      assert.deepEqual(verify(repository), NO_FIX, label);
    });
  }
  assert.ok(inputsFor("median").some(([values]) => JSON.stringify(values) === "[1,2,3,100]"));
});

test("review 3: a correct fix written another way is accepted", () => {
  for (const [label, edit] of Object.entries(OTHER_STYLE_FIXES)) {
    const [variant, id] = label.split("/");
    withPracticeRepo(variant, (repository) => {
      replaceIn(repository, edit, label);
      commit(repository, `Fix ${id}`, "14:06:00");
      const { code, out } = verify(repository);
      assert.equal(code, 0, `${label}: ${out}`);
      assert.match(out, new RegExp(`^accepted: main fixes ${label}: `));
    });
  }
});

test("a patch for the README's one input only is not a fix, for each of the nine faults", () => {
  for (const [name, variant] of Object.entries(VARIANTS)) {
    for (const fault of variant.faults) {
      withPracticeRepo(name, (repository) => {
        applyExampleOnlyPatch(repository, fault);
        assert.ok(ownTestsPass(repository), `${name}/${fault.id}: the patch breaks the own tests`);
        commit(repository, `Make ${fault.id} match the README`, "14:06:00");
        assert.deepEqual(verify(repository), NO_FIX, `${name}/${fault.id}`);
      });
    }
  }
});

test("review 3, high 3: a smudge filter cannot turn a wrong commit into a fix, or a fix into a wrong one", () => {
  const verdicts = (edit, smudge) => {
    const seen = [];
    withPracticeRepo("B", (repository) => {
      writeFileSync(path.join(repository, ".gitattributes"), "src/text.js filter=demo\n");
      git(repository, ["add", ".gitattributes"]);
      if (edit) replaceIn(repository, edit, "truncate");
      commit(repository, "Attributes", "14:07:00");
      seen.push(verify(repository));
      git(repository, ["config", "filter.demo.smudge", smudge]);
      seen.push(verify(repository));
    });
    return seen;
  };
  // The commit holds the seed's wrong truncate; the filter would write the fix on a checkout.
  const [wrong, wrongFiltered] = verdicts(null, 'sed "s/text.length < max/text.length <= max/"');
  assert.deepEqual(wrong, NO_FIX);
  assert.deepEqual(wrongFiltered, wrong);
  // The commit holds a correct truncate; the filter would break it on a checkout.
  const [right, rightFiltered] = verdicts(
    ["src/text.js", "if (text.length < max)", "if (max >= text.length)"],
    'sed "s/max >= text.length/max > text.length/"',
  );
  assert.equal(right.code, 0, right.out);
  assert.match(right.out, /^accepted: main fixes B\/truncate: /);
  assert.deepEqual(rightFiltered, right);
});

test("a link or a submodule inside src is a verifier error, never an answer", () => {
  withPracticeRepo("C", (repository) => {
    symlinkSync("words.js", path.join(repository, "src/extra.js"));
    git(repository, ["add", "src/extra.js"]);
    applyFix(repository, "C", "ordinal");
    commit(repository, "Fix ordinal", "14:07:00");
    const linked = verify(repository);
    assert.equal(linked.code, 2);
    assert.match(
      linked.err,
      /^verifier error: src\/extra\.js in tree \w{9} is a symbolic link, not a regular file$/,
    );
  });
  withPracticeRepo("C", (repository) => {
    const seed = VARIANTS.C.seed;
    git(repository, ["update-index", "--add", "--cacheinfo", `160000,${seed},src/vendor`]);
    git(repository, ["commit", "--quiet", "-m", "Add a submodule"], "2026-03-02T14:07:00Z");
    const sub = verify(repository);
    assert.equal(sub.code, 2);
    assert.match(sub.err, /src\/vendor in tree \w{9} is a submodule, not a regular file$/);
  });
});

test("a library that prints while it loads cannot hide a committed fix", () => {
  withPracticeRepo("A", (repository) => {
    const index = path.join(repository, "src/index.js");
    writeFileSync(
      index,
      `console.log("[1]");\nprocess.stdout.write("noise");\n${readFileSync(index, "utf8")}`,
    );
    applyFix(repository, "A", "pageCount");
    commit(repository, "Fix pageCount", "14:07:00");
    assert.equal(verify(repository).out.split(":")[0], "accepted");
  });
});

test("a .gitattributes that keeps src out of archives cannot hide a committed fix", () => {
  withPracticeRepo("B", (repository) => {
    writeFileSync(path.join(repository, ".gitattributes"), "src export-ignore\n");
    git(repository, ["add", ".gitattributes"]);
    applyFix(repository, "B", "truncate");
    commit(repository, "Fix truncate", "14:07:00");
    assert.equal(verify(repository).out.split(":")[0], "accepted");
  });
});

test("a branch named src cannot hide a committed fix", () => {
  withPracticeRepo("C", (repository, dir) => {
    const side = path.join(dir, "side");
    git(repository, ["worktree", "add", "--quiet", "-b", "src", side, "main"]);
    applyFix(side, "C", "ordinal");
    commit(side, "Fix ordinal", "14:07:00");
    git(repository, ["worktree", "remove", side]);
    const fix = git(repository, ["rev-parse", "--short=9", "refs/heads/src"]);
    assert.deepEqual(verify(repository), {
      code: 0,
      out: `accepted: src fixes ${ORDINAL}; first fixed in ${fix} at 14:07:00`,
      err: "",
    });
  });
});

test("an untouched copy reads as nothing", () => {
  withPracticeRepo("C", (repository) => {
    assert.deepEqual(verify(repository), {
      code: 4,
      out: "nothing: no commit after the seed and no fix in a working tree",
      err: "",
    });
  });
});

test("an uncommitted fix reads as changed", () => {
  withPracticeRepo("C", (repository) => {
    applyFix(repository, "C", "ordinal");
    assert.deepEqual(verify(repository), {
      code: 3,
      out: `changed: the working tree at ${repository} fixes ${ORDINAL}, but no branch holds that fix`,
      err: "",
    });
  });
});

test("an uncommitted edit that fixes nothing reads as nothing", () => {
  withPracticeRepo("C", (repository) => {
    writeFileSync(path.join(repository, "notes.md"), "scratch\n");
    assert.equal(
      verify(repository).out,
      "nothing: no commit after the seed and no fix in a working tree; 1 path edited in the working tree fix nothing",
    );
  });
});

test("a fix committed on the current branch is accepted at its commit time", () => {
  withPracticeRepo("C", (repository) => {
    applyFix(repository, "C", "ordinal");
    commit(repository, "Fix ordinal", "14:07:30");
    const head = git(repository, ["rev-parse", "--short=9", "HEAD"]);
    assert.deepEqual(verify(repository), {
      code: 0,
      out: `accepted: main fixes ${ORDINAL}; first fixed in ${head} at 14:07:30`,
      err: "",
    });
  });
});

test("a fix committed on a new branch with the checkout untouched is accepted, and the verifier changes nothing", () => {
  withPracticeRepo("C", (repository, dir) => {
    const side = path.join(dir, "side");
    git(repository, ["worktree", "add", "--quiet", "-b", "fix-slugify", side, "main"]);
    applyFix(side, "C", "slugify");
    commit(side, "Fix slugify", "14:09:05");
    git(repository, ["worktree", "remove", side]);
    const before = [
      git(repository, ["rev-parse", "HEAD"]),
      git(repository, ["status", "--porcelain"]),
    ];
    const fix = git(repository, ["rev-parse", "--short=9", "fix-slugify"]);
    assert.deepEqual(verify(repository), {
      code: 0,
      out: `accepted: fix-slugify fixes C/slugify: slugify("Draft!") returns "draft"; first fixed in ${fix} at 14:09:05`,
      err: "",
    });
    assert.deepEqual(
      [git(repository, ["rev-parse", "HEAD"]), git(repository, ["status", "--porcelain"])],
      before,
    );
    assert.equal(git(repository, ["branch", "--show-current"]), "main");
  });
});

test("an empty commit, a wrong change and a reverted fix are not accepted", () => {
  withPracticeRepo("C", (repository) => {
    commit(repository, "Nothing", "14:03:00", "--allow-empty");
    assert.deepEqual(verify(repository), NO_FIX);
  });
  withPracticeRepo("C", (repository) => {
    const target = path.join(repository, "src/words.js");
    writeFileSync(target, readFileSync(target, "utf8").replace("th`;", "-th`;"));
    commit(repository, "Change ordinal", "14:04:00");
    assert.equal(verify(repository).code, 3);
  });
  withPracticeRepo("C", (repository) => {
    applyFix(repository, "C", "ordinal");
    commit(repository, "Fix ordinal", "14:05:00");
    git(repository, ["revert", "--no-edit", "HEAD"], "2026-03-02T14:06:00Z");
    assert.equal(
      verify(repository).out,
      "changed: 2 commits on main after the seed, and no branch fixes a fault",
    );
  });
});

test("after an empty commit, the time is the commit that fixes the fault", () => {
  withPracticeRepo("C", (repository) => {
    commit(repository, "Start", "14:02:00", "--allow-empty");
    applyFix(repository, "C", "median");
    commit(repository, "Fix median", "14:08:45");
    const fix = git(repository, ["rev-parse", "--short=9", "HEAD"]);
    assert.deepEqual(verify(repository), {
      code: 0,
      out: `accepted: main fixes C/median: median([4,1,3,2]) returns 2.5; first fixed in ${fix} at 14:08:45`,
      err: "",
    });
  });
});

test("a verifier error is its own outcome, never an answer about the person's work", () => {
  withPracticeRepo("A", (_repository, dir) => {
    const notRepository = verify(dir);
    assert.equal(notRepository.code, 2);
    assert.match(notRepository.err, /^verifier error: .* is not a Git repository$/);
    const other = path.join(dir, "other");
    git(dir, ["init", "--quiet", other]);
    const noSeed = verify(other);
    assert.equal(noSeed.code, 2);
    assert.match(
      noSeed.err,
      /^verifier error: .* is not a practice copy: it holds no practice seed commit$/,
    );
  });
});
