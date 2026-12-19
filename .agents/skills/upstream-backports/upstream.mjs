import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const upstream = "elie222/rakazo";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd();
}

function assertSha(value) {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error("Expected a full commit SHA.");
}

function mainTip(remote, source) {
  const [sha] = git("ls-remote", "--exit-code", remote, "refs/heads/main").split("\t");
  assertSha(sha);
  git(
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    remote,
    `+${sha}:refs/upstream-backports/${source}`,
  );
  return sha;
}

function verifyOrigin(fork) {
  if (!/^[\w.-]+\/rakazo$/.test(fork) || fork.toLowerCase() === upstream) {
    throw new Error("Supply the fork as owner/rakazo.");
  }
  for (const flags of [[], ["--push"]]) {
    const url = git("remote", "get-url", ...flags, "--all", "origin");
    const target = url.match(
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/rakazo)(?:\.git)?$/i,
    );
    if (target?.[1].toLowerCase() !== fork.toLowerCase()) {
      throw new Error("Expected a single origin fetch and push destination matching the fork.");
    }
  }
}

function changes(base, tip) {
  git("merge-base", base, tip);
  const history = git(
    "log",
    "--fixed-strings",
    "--grep=Backport elie222/rakazo#",
    "--format=%B",
    `${tip}..${base}`,
  );
  const landed = new Set(
    Array.from(
      history.matchAll(
        /^[ \t]*(?:[-*] )?Backport elie222\/rakazo#\d+ \(([0-9a-f]{40})\)\.?[ \t]*$/gm,
      ),
      (match) => match[1],
    ),
  );
  const entries = git("log", "--first-parent", "--format=%H %s", `${base}..${tip}`);
  const result = new Map();
  for (const line of entries.split("\n").filter(Boolean)) {
    const sha = line.slice(0, 40);
    const title = line.slice(41).replace(/\p{Cc}/gu, " ");
    result.set(sha, { status: landed.has(sha) ? "landed" : "candidate", title });
  }
  return result;
}

function check(base, tip, picks) {
  for (const sha of [base, tip, ...picks]) assertSha(sha);
  if (new Set(picks).size !== picks.length) throw new Error("Remove duplicate selections.");
  const commits = changes(base, tip);
  for (const sha of picks) {
    if (!commits.has(sha)) throw new Error(`${sha} is outside the candidate list.`);
    if (commits.get(sha).status === "landed") throw new Error(`${sha} already landed.`);
  }
  const directory = mkdtempSync(join(tmpdir(), "upstream-check-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
    execFileSync("git", ["read-tree", base], { env });
    for (const sha of picks) {
      console.log(`Checking ${sha}`);
      const patch = execFileSync(
        "git",
        ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", `${sha}^1`, sha],
        {
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      execFileSync("git", ["apply", "--cached", "--whitespace=nowarn"], {
        env,
        input: patch,
        stdio: "pipe",
      });
    }
    console.log(`${picks.length} patches applied in order to a temporary index at ${base}.`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main([command, base, tip, ...picks]) {
  if (command === "scan" && base && !tip) {
    verifyOrigin(base);
    const forkTip = mainTip("origin", "fork");
    const upstreamTip = mainTip(`https://github.com/${upstream}.git`, "upstream");
    const commits = changes(forkTip, upstreamTip);
    console.log(`Fork ${base} ${forkTip}\nUpstream ${upstream} ${upstreamTip}`);
    const [forkOnly, upstreamOnly] = git(
      "rev-list",
      "--left-right",
      "--count",
      `${forkTip}...${upstreamTip}`,
    ).split(/\s+/);
    const landed = [...commits.values()].filter((entry) => entry.status === "landed").length;
    console.log(`Unique commits by ancestry: ${forkOnly} fork, ${upstreamOnly} upstream`);
    console.log(
      `Upstream first-parent changes: ${commits.size} total, ${landed} landed, ${commits.size - landed} candidates`,
    );
    for (const [sha, { status, title }] of commits) console.log(`${status}\t${sha}\t${title}`);
    return;
  }
  if (command === "check" && picks.length) return check(base, tip, picks);
  throw new Error(
    "Usage: node upstream.mjs scan OWNER/rakazo | check FORK_SHA UPSTREAM_SHA PICK_SHA...",
  );
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
