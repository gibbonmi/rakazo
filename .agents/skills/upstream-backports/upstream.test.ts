import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("./upstream.mjs", import.meta.url));

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "backports-"));
  const ssh = join(cwd, "upload");
  writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$FORK"\n', { mode: 0o755 });
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file:ssh",
    GIT_SSH: ssh,
    GIT_SSH_VARIANT: "simple",
    FORK: cwd,
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8" });
  function commit(text: string, message: string) {
    writeFileSync(join(cwd, "file"), text);
    git("add", "file");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("remote", "add", "origin", "git@github.com:example/rakazo.git");
  return { cwd, git, run, commit };
}

it("rejects an upstream push URL even when the fetch URL matches the fork", ({
  onTestFinished,
}) => {
  const { cwd, git, run } = fixture();
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  git("remote", "set-url", "--push", "origin", "https://github.com/elie222/rakazo.git");
  const result = run("scan", "example/rakazo");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("origin");
});

it("retains the scanned tips and checks dependencies without changing staged work", ({
  onTestFinished,
}) => {
  const { cwd, git, run, commit } = fixture();
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const initial = commit("initial\n", "base");
  const landed = commit("ported\n", "first (#1)");
  const prerequisite = commit("prepared\n", "prepare (#2)");
  const tip = commit("complete\n", "finish (#3)");
  const upstream = join(cwd, "source.git");
  git("clone", "-q", "--bare", "--no-local", ".", upstream);
  git("config", `url.${upstream}.insteadOf`, "https://github.com/elie222/rakazo.git");
  git("reset", "--hard", initial);
  const fork = commit(
    "ported\n",
    `squash\n\n  * Backport elie222/rakazo#1 (${landed})\nPartial Backport elie222/rakazo#2 (${prerequisite}).`,
  );
  git("reflog", "expire", "--expire=now", "--all");
  git("prune");
  writeFileSync(join(cwd, "file"), "staged\n");
  git("add", "file");
  const staged = git("write-tree");
  const scan = run("scan", "example/rakazo");
  expect(scan.status, scan.stderr).toBe(0);
  expect(scan.stdout).toContain(`landed\t${landed}\t`);
  expect(scan.stdout).toContain(`candidate\t${prerequisite}\t`);
  expect(git("remote")).toBe("origin");
  git("prune");
  const check = (...picks: string[]) => run("check", fork, tip, ...picks);
  expect(check(landed).stderr).toContain("already landed");
  expect(check(tip, tip).stderr).toContain("duplicate");
  expect(check(initial).stderr).toContain("outside");
  expect(check(tip, prerequisite).status).toBe(1);
  const ordered = check(prerequisite, tip);
  expect(ordered.status, ordered.stderr).toBe(0);
  expect(git("write-tree")).toBe(staged);
  expect(git("rev-parse", "HEAD")).toBe(fork);
  expect(git("diff")).toBe("");
});
