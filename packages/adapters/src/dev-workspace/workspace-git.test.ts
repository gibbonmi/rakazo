import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyWorkspaceFileEdit,
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  listWorkspaceFiles,
  prepareCleanCandidateArchiveEntries,
  readWorkspaceFile,
  removeTaskWorktree,
  resolveBaseCommit,
  restoreFileRollbackState,
  searchWorkspaceFiles,
  verifyLineFeedbackAnchor,
} from "./workspace-git.js";
import { commitFixture, withLostOutput } from "./workspace-git.test-support.js";
import {
  BUILTIN_PATCH_WHITESPACE_CHECK,
  BUILTIN_PATCH_WHITESPACE_CHECK_NAME,
  detectAuthorizedChecksAtCommit,
  listAuthorizedRepositories,
  matchesWriteScope,
  parseWorkspaceRootsBySpaceFromEnv,
  parseWorkspaceRootsFromEnv,
  RepositoryInspectionTimeoutError,
  resolveAuthorizedProjectChecks,
  resolveAuthorizedRepository,
  resolveProjectRepository,
  resolveSavedProjectCheckAtCommit,
  safeGitEnv,
  validateProjectCheckCommand,
  workspaceRootsForSpace,
} from "./workspace-security.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSampleGitRepo(parentDir: string, name: string): { repoPath: string; head: string } {
  const repoPath = path.join(parentDir, name);
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(path.join(repoPath, ".gitignore"), "dist/\n*.log\n", "utf8");
  writeFileSync(
    path.join(repoPath, "package.json"),
    JSON.stringify({
      name,
      scripts: {
        test: "node --test src/format.test.mjs",
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/format.mjs"),
    `export function formatBytes(bytes) {\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, "src/format.test.mjs"),
    `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { formatBytes } from "./format.mjs";\ntest("formats bytes", () => {\n  assert.equal(formatBytes(512), "512 B");\n});\n`,
    "utf8",
  );
  writeFileSync(path.join(repoPath, "AGENTS.md"), "# Repo rules\n", "utf8");
  symlinkSync("AGENTS.md", path.join(repoPath, "CLAUDE.md"));
  writeFileSync(path.join(repoPath, ".env"), "SECRET_TOKEN=super-secret-value\n", "utf8");
  writeFileSync(path.join(repoPath, ".env.example"), "SECRET_TOKEN=replace-me\n", "utf8");

  return commitFixture(repoPath, [
    ".gitignore",
    "package.json",
    "src",
    "AGENTS.md",
    "CLAUDE.md",
    ".env.example",
  ]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dev-workspace security and real git operations", () => {
  it("anchors empty added lines without accepting an empty selection on a nonempty line", () => {
    const anchor = {
      path: "a.ts",
      side: "add" as const,
      selectedText: "",
      changedFiles: [
        {
          path: "a.ts",
          status: "added" as const,
          additions: 2,
          deletions: 0,
          patch: "@@ -0,0 +1,2 @@\n+\n+text\n",
        },
      ],
    };
    expect(() => verifyLineFeedbackAnchor({ ...anchor, lineStart: 1, lineEnd: 1 })).not.toThrow();
    expect(() => verifyLineFeedbackAnchor({ ...anchor, lineStart: 2, lineEnd: 2 })).toThrow(
      /no longer matches/i,
    );
  });

  it("lists only authorized repositories, detects trusted checks, and rejects custom check definitions", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const outsideDir = makeTempDir("rakazo-outside-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "alpha-repo");
    createSampleGitRepo(outsideDir, "secret-repo");

    const authorized = await listAuthorizedRepositories([rootsDir]);
    expect(authorized).toHaveLength(1);
    expect(authorized[0]?.canonicalPath).toBe(repoPath);
    expect(authorized[0]?.defaultBaseCommit).toBe(head);
    expect(authorized[0]?.detectedChecks).toEqual([
      BUILTIN_PATCH_WHITESPACE_CHECK,
      { name: "test", command: "node", args: ["--test", "src/format.test.mjs"] },
    ]);

    const resolved = await resolveAuthorizedRepository([rootsDir], authorized[0]!.repositoryKey);
    expect(resolved.canonicalPath).toBe(repoPath);

    await expect(resolveAuthorizedRepository([rootsDir], outsideDir)).rejects.toThrow(
      /authorized/i,
    );
    await expect(resolveAuthorizedRepository([rootsDir], "../secret-repo")).rejects.toThrow(
      /authorized/i,
    );

    const detected = await detectAuthorizedChecksAtCommit(repoPath, head);
    expect(resolveAuthorizedProjectChecks(detected, [BUILTIN_PATCH_WHITESPACE_CHECK])).toEqual([
      BUILTIN_PATCH_WHITESPACE_CHECK,
    ]);
    expect(() =>
      resolveAuthorizedProjectChecks(detected, [
        { name: "custom", command: "node", args: ["--test", "src/format.test.mjs"] },
      ]),
    ).toThrow(/Custom check definition/i);

    expect(() =>
      validateProjectCheckCommand({ name: "bad", command: "bash", args: ["-c", "echo hi"] }),
    ).toThrow(/allowlist/i);
    expect(() =>
      validateProjectCheckCommand({
        name: "eval",
        command: "node",
        args: ["-e", "process.exit(0)"],
      }),
    ).toThrow(/Inline code evaluation/i);
    expect(() =>
      validateProjectCheckCommand({ name: "push", command: "git", args: ["push"] }),
    ).toThrow(/read-only git/i);
  });

  it("asks for a retry when Git's answer is lost, and refuses when Git answers with nothing", async () => {
    const { repoPath } = createSampleGitRepo(makeTempDir("rakazo-roots-"), "app");
    const lookUp = () => resolveAuthorizedRepository([repoPath], "app");
    await expect(withLostOutput("rev-parse", lookUp)).rejects.toBeInstanceOf(
      RepositoryInspectionTimeoutError,
    );

    const silentGitDir = makeTempDir("rakazo-git-");
    writeFileSync(path.join(silentGitDir, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", silentGitDir);
    await expect(lookUp().finally(() => vi.unstubAllEnvs())).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("detects regular pnpm lockfiles at the pinned commit and confines legacy npm to saved checks", async () => {
    const { repoPath } = createSampleGitRepo(makeTempDir("rakazo-package-"), "scripts");
    const commit = () => commitFixture(repoPath, ["package.json", "pnpm-lock.yaml"]).head;
    const manifest = path.join(repoPath, "package.json");
    const lock = path.join(repoPath, "pnpm-lock.yaml");
    const limitBytes = 1024 * 1024;
    const scripts = { lint: "biome check .", test: "node --test src/format.test.mjs" };
    const npmLintCheck = { name: "lint", command: "npm", args: ["run", "lint"] };
    const pnpmLintCheck = { ...npmLintCheck, command: "pnpm" };
    writeFileSync(manifest, JSON.stringify({ scripts }));
    writeFileSync(lock, "a".repeat(limitBytes));
    const atLimitCommit = commit();
    writeFileSync(lock, "a".repeat(limitBytes + 1));
    const oversizedLockCommit = commit();
    rmSync(lock);
    symlinkSync("package.json", lock);
    const symlinkCommit = commit();
    expect(await detectAuthorizedChecksAtCommit(repoPath, symlinkCommit)).toContainEqual(
      npmLintCheck,
    );
    expect(await detectAuthorizedChecksAtCommit(repoPath, atLimitCommit)).toContainEqual(
      pnpmLintCheck,
    );
    await expect(
      resolveSavedProjectCheckAtCommit(repoPath, atLimitCommit, npmLintCheck),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const detected = await detectAuthorizedChecksAtCommit(repoPath, oversizedLockCommit);
    expect(detected).toContainEqual(pnpmLintCheck);
    expect(() => resolveAuthorizedProjectChecks(detected, [npmLintCheck])).toThrow(/custom check/i);
    await expect(
      resolveSavedProjectCheckAtCommit(repoPath, oversizedLockCommit, npmLintCheck),
    ).resolves.toEqual(npmLintCheck);
    for (const invalid of [
      { ...npmLintCheck, cwd: "src" },
      { ...npmLintCheck, args: ["run", "lint", "--write"] },
      { ...npmLintCheck, name: "test", args: ["run", "test"] },
      { ...npmLintCheck, name: "check", args: ["run", "check"] },
    ]) {
      await expect(
        resolveSavedProjectCheckAtCommit(repoPath, oversizedLockCommit, invalid),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    writeFileSync(manifest, JSON.stringify({ scripts, pad: "x".repeat(limitBytes) }));
    expect(await detectAuthorizedChecksAtCommit(repoPath, commit())).toEqual([
      BUILTIN_PATCH_WHITESPACE_CHECK,
    ]);
  });

  it("blocks escaping, in-repo, and dangling symlinks as well as sensitive paths and out-of-scope edits", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const outsideDir = makeTempDir("rakazo-outside-");
    writeFileSync(path.join(outsideDir, "host-secret.txt"), "top-secret-host-data", "utf8");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "beta-repo");
    const baseCommit = await resolveBaseCommit(repoPath, "main");
    expect(baseCommit).toBe(head);

    await expect(
      readWorkspaceFile({ repoPath, baseCommit, relativePath: "CLAUDE.md" }),
    ).rejects.toThrow(/Symlink traversal/i);

    const worktreePath = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-1",
      generation: 1,
      repoPath,
      baseCommit,
    });

    symlinkSync(
      path.join(outsideDir, "host-secret.txt"),
      path.join(worktreePath, "src/escape.txt"),
    );
    const danglingTarget = path.join(outsideDir, "must-never-be-created.txt");
    symlinkSync(danglingTarget, path.join(worktreePath, "src/dangling.txt"));
    symlinkSync(
      path.join(worktreePath, "package.json"),
      path.join(worktreePath, "src/in-repo.json"),
    );

    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: "CLAUDE.md" }),
    ).rejects.toThrow(/Symlink traversal/i);
    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: "src/escape.txt" }),
    ).rejects.toThrow(/Symlink traversal/i);
    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: "src/in-repo.json" }),
    ).rejects.toThrow(/Symlink traversal/i);
    await expect(
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "src/dangling.txt",
        writeScope: ["src/"],
        content: "must not escape",
      }),
    ).rejects.toThrow(/Symlink traversal/i);
    expect(existsSync(danglingTarget)).toBe(false);

    await expect(
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "src/in-repo.json",
        writeScope: ["src/"],
        content: "{}",
      }),
    ).rejects.toThrow(/Symlink traversal/i);

    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: "../outside" }),
    ).rejects.toThrow(/escapes/i);
    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: ".git/HEAD" }),
    ).rejects.toThrow(/sensitive path/i);
    await expect(
      readWorkspaceFile({ repoPath, worktreePath, baseCommit, relativePath: ".env" }),
    ).rejects.toThrow(/sensitive path/i);

    const example = await readWorkspaceFile({
      repoPath,
      worktreePath,
      baseCommit,
      relativePath: ".env.example",
    });
    expect(example.content).toContain("SECRET_TOKEN=replace-me");

    expect(matchesWriteScope("src/format.mjs", [])).toBe(false);
    expect(matchesWriteScope("src/format.mjs", ["src/"])).toBe(true);
    expect(matchesWriteScope("package.json", ["src/"])).toBe(false);

    await expect(
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "package.json",
        writeScope: ["src/"],
        content: "{}",
      }),
    ).rejects.toThrow(/outside the approved plan write scope/i);

    await expect(
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "src/format.mjs",
        writeScope: ["src/"],
        content: "const key = '-----BEGIN PRIVATE KEY-----\\nabc';\n",
      }),
    ).rejects.toThrow(/credentials/i);

    await removeTaskWorktree(repoPath, worktreePath);
  });

  it("rejects gitignored edits, suppresses git hooks and diff config side effects, uses literal pathspecs, and rolls back disk state", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "hardened-repo");

    const hookMarker = path.join(stateDir, "hook-ran.txt");
    const hookPath = path.join(repoPath, ".git/hooks/post-checkout");
    writeFileSync(hookPath, `#!/bin/sh\necho ran > "${hookMarker}"\n`, "utf8");
    chmodSync(hookPath, 0o755);
    execFileSync("git", ["config", "diff.noprefix", "true"], { cwd: repoPath, env: safeGitEnv() });
    execFileSync("git", ["config", "diff.mnemonicPrefix", "true"], {
      cwd: repoPath,
      env: safeGitEnv(),
    });

    const worktreePath = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-hardened",
      generation: 1,
      repoPath,
      baseCommit: head,
    });
    expect(existsSync(hookMarker)).toBe(false);

    await expect(
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "dist/out.js",
        writeScope: ["."],
        content: "export const ignored = true;\n",
      }),
    ).rejects.toThrow(/ignored by Git/i);
    expect(existsSync(path.join(worktreePath, "dist/out.js"))).toBe(false);

    await expect(
      applyWorkspaceFileEdit({
        worktreePath,
        relativePath: "src/debug.log",
        writeScope: ["src/"],
        content: "log line\n",
      }),
    ).rejects.toThrow(/ignored by Git/i);
    expect(existsSync(path.join(worktreePath, "src/debug.log"))).toBe(false);

    const magicListed = await listWorkspaceFiles({
      repoPath,
      worktreePath,
      baseCommit: head,
      prefix: ":(top)src",
    });
    expect(magicListed).toEqual([]);

    const editCreated = await applyWorkspaceFileEdit({
      worktreePath,
      relativePath: "src/nested/temp.mjs",
      writeScope: ["src/"],
      content: "export const value = 1;\n",
    });
    const snapshotWithNoPrefixConfig = await captureWorkspaceSnapshot({
      worktreePath,
      baseCommit: head,
    });
    expect(snapshotWithNoPrefixConfig.changedFiles.map((file) => file.path)).toEqual([
      "src/nested/temp.mjs",
    ]);
    expect(snapshotWithNoPrefixConfig.patchText).toContain(
      "diff --git a/src/nested/temp.mjs b/src/nested/temp.mjs",
    );

    restoreFileRollbackState(editCreated.rollback);
    expect(existsSync(path.join(worktreePath, "src/nested/temp.mjs"))).toBe(false);
    expect(existsSync(path.join(worktreePath, "src/nested"))).toBe(false);

    const originalFormat = readFileSync(path.join(worktreePath, "src/format.mjs"), "utf8");
    const editModified = await applyWorkspaceFileEdit({
      worktreePath,
      relativePath: "src/format.mjs",
      writeScope: ["src/"],
      content: "export const broken = true;\n",
    });
    restoreFileRollbackState(editModified.rollback);
    expect(readFileSync(path.join(worktreePath, "src/format.mjs"), "utf8")).toBe(originalFormat);

    await removeTaskWorktree(repoPath, worktreePath);
  });

  it("runs no hook declared in Git config while it sets up, edits, captures and removes a workspace", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "config-hooks-repo");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: safeGitEnv(), encoding: "utf8", stdio: "pipe" });
    const [major, minor] = (/(\d+)\.(\d+)/.exec(git(repoPath, "version")) ?? [])
      .slice(1)
      .map(Number);
    const gitAtLeast = (wantMajor: number, wantMinor: number) =>
      major! > wantMajor || (major === wantMajor && minor! >= wantMinor);

    const marker = path.join(stateDir, "hook-ran.txt");
    const events = ["post-checkout", "post-index-change", "reference-transaction"];
    const hookConfig = (name: string) =>
      [
        `[hook "${name}"]`,
        `\tcommand = echo ${name} >> '${marker}' #`,
        ...events.map((event) => `\tevent = ${event}`),
      ].join("\n");
    writeFileSync(path.join(stateDir, "repo-hooks.inc"), hookConfig("Planted guard.v2"));
    git(repoPath, "config", "include.path", path.join(stateDir, "repo-hooks.inc"));
    // Git before 2.55 has no switch for a hook only a linked worktree's config includes.
    if (gitAtLeast(2, 55)) {
      const included = path.join(stateDir, "worktree-hooks.inc");
      writeFileSync(included, hookConfig("worktree only"));
      git(repoPath, "config", "includeIf.gitdir:**/worktrees/**.path", included);
    }

    git(repoPath, "worktree", "add", "-q", "--detach", path.join(stateDir, "probe"), head);
    const fired = existsSync(marker) ? readFileSync(marker, "utf8") : "";
    expect(fired.includes("Planted guard.v2")).toBe(gitAtLeast(2, 54));
    expect(fired.includes("worktree only")).toBe(gitAtLeast(2, 55));
    git(repoPath, "worktree", "remove", "--force", path.join(stateDir, "probe"));
    rmSync(marker, { force: true });

    const worktreePath = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-config-hooks",
      generation: 1,
      repoPath,
      baseCommit: head,
    });
    await applyWorkspaceFileEdit({
      worktreePath,
      relativePath: "src/added.mjs",
      writeScope: ["src/"],
      content: "export const added = true;\n",
    });
    await listWorkspaceFiles({ repoPath, worktreePath, baseCommit: head });
    const snapshot = await captureWorkspaceSnapshot({ worktreePath, baseCommit: head });
    await prepareCleanCandidateArchiveEntries({
      worktreePath,
      baseCommit: head,
      expectedTreeDigest: snapshot.treeDigest,
    });
    await removeTaskWorktree(repoPath, worktreePath);
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
  });

  it("refuses a repository with a non-UTF-8 config hook name without running it", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "latin1-hook-repo");
    const marker = path.join(stateDir, "hook-ran.txt");
    const configPath = path.join(repoPath, ".git", "config");
    const existing = readFileSync(configPath);
    const hookBytes = Buffer.concat([
      Buffer.from('\n[hook "caf', "utf8"),
      Buffer.from([0xe9]),
      Buffer.from(`"]\n\tcommand = echo ran >> '${marker}'\n\tevent = post-index-change\n`, "utf8"),
    ]);
    writeFileSync(configPath, Buffer.concat([existing, hookBytes]));

    await expect(
      ensureTaskWorktree({
        stateDir,
        spaceId: "space-1",
        taskId: "task-latin1-hook",
        generation: 1,
        repoPath,
        baseCommit: head,
      }),
    ).rejects.toThrow(/not valid UTF-8/);
    expect(existsSync(marker)).toBe(false);
  });

  it("isolates parallel task worktrees, skips tracked symlinks in clean candidate archives, and verifies anchored feedback", async () => {
    const rootsDir = makeTempDir("rakazo-roots-");
    const stateDir = makeTempDir("rakazo-state-");
    const freshCloneDir = makeTempDir("rakazo-apply-");
    const { repoPath, head } = createSampleGitRepo(rootsDir, "gamma-repo");

    const listedBefore = await listWorkspaceFiles({ repoPath, baseCommit: head });
    expect(listedBefore).toContain("src/format.mjs");
    expect(listedBefore).not.toContain(".env");
    const searchBefore = await searchWorkspaceFiles({
      repoPath,
      baseCommit: head,
      query: "formatBytes",
    });
    expect(searchBefore.length).toBeGreaterThan(0);

    const wtA = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-a",
      generation: 1,
      repoPath,
      baseCommit: head,
    });
    const wtB = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-1",
      taskId: "task-b",
      generation: 1,
      repoPath,
      baseCommit: head,
    });

    await applyWorkspaceFileEdit({
      worktreePath: wtA,
      relativePath: "src/format.mjs",
      writeScope: ["src/"],
      content: `export function formatBytes(bytes) {\n  if (bytes >= 1024 ** 5) return \`\${bytes / 1024 ** 5} PB\`;\n  if (bytes >= 1024 ** 4) return \`\${bytes / 1024 ** 4} TB\`;\n  return \`\${bytes} B\`;\n}\n`,
    });
    await applyWorkspaceFileEdit({
      worktreePath: wtA,
      relativePath: "src/pb.mjs",
      writeScope: ["src/"],
      content: `export const PETABYTE = 1024 ** 5;\n`,
    });

    const snapA = await captureWorkspaceSnapshot({ worktreePath: wtA, baseCommit: head });
    const snapB = await captureWorkspaceSnapshot({ worktreePath: wtB, baseCommit: head });
    expect(snapA.changedFiles.map((file) => file.path)).toEqual(["src/format.mjs", "src/pb.mjs"]);
    expect(snapA.treeDigest).not.toBe(cleanBaseTreeDigest(head));
    expect(snapB.changedFiles).toEqual([]);
    expect(snapB.treeDigest).toBe(cleanBaseTreeDigest(head));
    expect(readFileSync(path.join(repoPath, "src/format.mjs"), "utf8")).not.toContain("PB");

    writeFileSync(path.join(wtA, "ignored-runtime.log"), "not exported\n", "utf8");
    const archive = await prepareCleanCandidateArchiveEntries({
      worktreePath: wtA,
      baseCommit: head,
      expectedTreeDigest: snapA.treeDigest,
      expectedPatchText: snapA.patchText,
    });
    try {
      const archivedPaths = archive.entries.map((entry) => entry.path);
      expect(archivedPaths).toContain("src/format.mjs");
      expect(archivedPaths).toContain("src/pb.mjs");
      expect(archivedPaths).toContain("AGENTS.md");
      expect(archivedPaths).not.toContain("CLAUDE.md");
      expect(archivedPaths).not.toContain("ignored-runtime.log");
      expect(archivedPaths).not.toContain(".env");
    } finally {
      archive.cleanup();
    }

    const clonePath = path.join(freshCloneDir, "clone");
    execFileSync("git", ["clone", repoPath, clonePath], { env: safeGitEnv() });
    const patchFile = path.join(freshCloneDir, "candidate.patch");
    writeFileSync(patchFile, snapA.patchText, "utf8");
    execFileSync("git", ["apply", "--check", patchFile], { cwd: clonePath, env: safeGitEnv() });

    expect(() =>
      verifyLineFeedbackAnchor({
        changedFiles: snapA.changedFiles,
        path: "src/format.mjs",
        side: "add",
        lineStart: 2,
        lineEnd: 2,
        selectedText: "1024 ** 5",
      }),
    ).not.toThrow();
    expect(() =>
      verifyLineFeedbackAnchor({
        changedFiles: snapA.changedFiles,
        path: "src/format.mjs",
        side: "add",
        lineStart: 2,
        lineEnd: 2,
        selectedText: "nonexistent text",
      }),
    ).toThrow(/no longer matches/i);

    await removeTaskWorktree(repoPath, wtA);
    await removeTaskWorktree(repoPath, wtB);
  });

  it.each(["config", "status", "diff", "write-tree", "ls-files"])(
    "refuses a snapshot when Git succeeds but its %s output is lost",
    async (command) => {
      const { repoPath, head } = createSampleGitRepo(makeTempDir("rakazo-roots-"), "lost-repo");
      execFileSync("git", ["config", "hook.planted.command", "true"], {
        cwd: repoPath,
        env: safeGitEnv(),
      });
      writeFileSync(path.join(repoPath, "src/format.mjs"), "export const changed = 1;\n", "utf8");
      const prepare = () =>
        prepareCleanCandidateArchiveEntries({ worktreePath: repoPath, baseCommit: head });

      (await prepare()).cleanup();
      await expect(withLostOutput(command, prepare)).rejects.toThrow(/timed out/);
    },
  );

  it("archives the recorded files whatever Git's display settings, and refuses any others", async () => {
    const { repoPath, head } = createSampleGitRepo(makeTempDir("rakazo-roots-"), "display-repo");
    const changedFile = path.join(repoPath, "src/format.mjs");
    writeFileSync(changedFile, "export const changed = 1;\n", "utf8");
    const workspace = { worktreePath: repoPath, baseCommit: head };
    const recorded = await captureWorkspaceSnapshot(workspace);
    const withoutTreeId = {
      expectedTreeDigest: recorded.treeDigest,
      expectedPatchText: recorded.patchText,
      expectedTreeId: null,
    };
    const withTreeId = { ...withoutTreeId, expectedTreeId: recorded.treeId };
    const archivedEntries = async (
      expected: Partial<Parameters<typeof prepareCleanCandidateArchiveEntries>[0]>,
    ) => {
      const archive = await prepareCleanCandidateArchiveEntries({ ...workspace, ...expected });
      archive.cleanup();
      return archive.entries;
    };
    const setIdLength = (length: string) =>
      execFileSync("git", ["config", "core.abbrev", length], { cwd: repoPath, env: safeGitEnv() });
    const recordedEntries = await archivedEntries(withTreeId);

    setIdLength("12");
    expect((await captureWorkspaceSnapshot(workspace)).patchText).not.toBe(recorded.patchText);
    expect(await archivedEntries(withTreeId)).toEqual(recordedEntries);

    setIdLength("7");
    expect(await archivedEntries(withoutTreeId)).toEqual(recordedEntries);
    chmodSync(changedFile, 0o755);
    for (const expected of [withTreeId, withoutTreeId]) {
      await expect(archivedEntries(expected)).rejects.toThrow(/no longer match the recorded/);
    }
    writeFileSync(changedFile, "export const changed = 2;\n", "utf8");
    for (const expected of [withTreeId, withoutTreeId]) {
      await expect(archivedEntries(expected)).rejects.toMatchObject({ code: "CONFLICT" });
    }
  });

  it("keeps a worktree Git finished adding when only the command's output is lost", async () => {
    const { repoPath, head } = createSampleGitRepo(makeTempDir("rakazo-roots-"), "written-repo");
    const worktreePath = await withLostOutput("worktree", () =>
      ensureTaskWorktree({
        stateDir: makeTempDir("rakazo-state-"),
        spaceId: "space-1",
        taskId: "task-written",
        generation: 1,
        repoPath,
        baseCommit: head,
      }),
    );
    expect(existsSync(path.join(worktreePath, "src/format.mjs"))).toBe(true);
  });

  it("refuses a list of files when Git's output is lost", async () => {
    const { repoPath, head } = createSampleGitRepo(makeTempDir("rakazo-roots-"), "listed-repo");
    const list = () => listWorkspaceFiles({ repoPath, worktreePath: repoPath, baseCommit: head });
    expect(await list()).toContain("src/format.mjs");
    await expect(withLostOutput("ls-files", list)).rejects.toThrow(/timed out/);
  });

  it("supports the real Rakazo repository including tracked symlinks", async () => {
    const rakazoRoot = path.resolve(import.meta.dirname, "../../../..");
    if (!existsSync(path.join(rakazoRoot, ".git"))) return;
    const claudeSymlinkPath = path.join(rakazoRoot, "apps/exact/CLAUDE.md");
    if (!existsSync(claudeSymlinkPath) || !lstatSync(claudeSymlinkPath).isSymbolicLink()) return;

    const head = await resolveBaseCommit(rakazoRoot, "HEAD");
    const checks = await detectAuthorizedChecksAtCommit(rakazoRoot, head);
    expect(checks[0]?.name).toBe(BUILTIN_PATCH_WHITESPACE_CHECK_NAME);
    expect(checks).toContainEqual({ name: "lint", command: "pnpm", args: ["run", "lint"] });

    await expect(
      readWorkspaceFile({
        repoPath: rakazoRoot,
        baseCommit: head,
        relativePath: "apps/exact/CLAUDE.md",
      }),
    ).rejects.toThrow(/Symlink traversal/i);

    const stateDir = makeTempDir("rakazo-real-wt-");
    const worktreePath = await ensureTaskWorktree({
      stateDir,
      spaceId: "space-real",
      taskId: "task-real",
      generation: 1,
      repoPath: rakazoRoot,
      baseCommit: head,
    });
    try {
      await expect(
        readWorkspaceFile({
          repoPath: rakazoRoot,
          worktreePath,
          baseCommit: head,
          relativePath: "apps/exact/CLAUDE.md",
        }),
      ).rejects.toThrow(/Symlink traversal/i);

      const snapshot = await captureWorkspaceSnapshot({ worktreePath, baseCommit: head });
      expect(snapshot.treeDigest).toBe(cleanBaseTreeDigest(head));
      const archive = await prepareCleanCandidateArchiveEntries({
        worktreePath,
        baseCommit: head,
        expectedTreeDigest: snapshot.treeDigest,
        expectedPatchText: snapshot.patchText,
      });
      try {
        const paths = new Set(archive.entries.map((entry) => entry.path));
        expect(paths.has("package.json")).toBe(true);
        expect(paths.has("apps/exact/CLAUDE.md")).toBe(false);
        expect(paths.has(".claude/skills")).toBe(false);
        expect(paths.has(".depot/actions")).toBe(false);
      } finally {
        archive.cleanup();
      }
    } finally {
      await removeTaskWorktree(rakazoRoot, worktreePath);
    }
  });
});

describe("Space workspace roots", () => {
  it("gives a listed Space only its own checkouts and leaves other Spaces on the shared roots", async () => {
    const sharedDir = makeTempDir("rakazo-shared-");
    const spaceDir = makeTempDir("rakazo-space-");
    const { repoPath: sharedApp } = createSampleGitRepo(sharedDir, "app");
    const { repoPath: spaceApp } = createSampleGitRepo(spaceDir, "app");
    const { repoPath: spaceDocs } = createSampleGitRepo(spaceDir, "docs");
    createSampleGitRepo(spaceDir, "unlisted");
    const sharedRoots = parseWorkspaceRootsFromEnv(sharedApp);
    const rootsBySpace = parseWorkspaceRootsBySpaceFromEnv(
      JSON.stringify({ "space-scoped": [spaceApp, spaceDocs, spaceApp], "space-none": [] }),
    );
    const scopedRoots = workspaceRootsForSpace("space-scoped", sharedRoots, rootsBySpace);
    const otherRoots = workspaceRootsForSpace("space-other", sharedRoots, rootsBySpace);

    const scopedRepositories = await listAuthorizedRepositories(scopedRoots);
    expect(scopedRepositories.map((repo) => [repo.repositoryKey, repo.canonicalPath])).toEqual([
      ["app", spaceApp],
      ["docs", spaceDocs],
    ]);
    const otherRepositories = await listAuthorizedRepositories(otherRoots);
    expect(otherRepositories.map((repo) => [repo.repositoryKey, repo.canonicalPath])).toEqual([
      ["app", sharedApp],
    ]);
    expect(workspaceRootsForSpace("space-none", sharedRoots, rootsBySpace)).toEqual([]);
    expect(workspaceRootsForSpace("space-other", sharedRoots, undefined)).toEqual([sharedApp]);

    // The same key names a different checkout in each Space, so a saved project never follows it.
    const sharedProject = { repositoryKey: "app", repositoryPath: sharedApp };
    await expect(resolveProjectRepository(otherRoots, sharedProject)).resolves.toMatchObject({
      canonicalPath: sharedApp,
    });
    await expect(resolveProjectRepository(scopedRoots, sharedProject)).rejects.toThrow(
      /no longer resolves to its authorized path/,
    );
  });

  it("authorizes nothing for a Space checkout that later stops being a checkout, moves or vanishes", async () => {
    const spaceDir = makeTempDir("rakazo-space-");
    const { repoPath: spaceApp } = createSampleGitRepo(spaceDir, "app");
    const { repoPath: spaceDocs } = createSampleGitRepo(spaceDir, "docs");
    const { repoPath: spaceSite } = createSampleGitRepo(spaceDir, "site");
    const { repoPath: sharedApp } = createSampleGitRepo(makeTempDir("rakazo-shared-"), "shared");
    const { repoPath: elsewhere } = createSampleGitRepo(makeTempDir("rakazo-other-"), "elsewhere");
    const sharedRoots = parseWorkspaceRootsFromEnv(sharedApp);
    const rootsBySpace = parseWorkspaceRootsBySpaceFromEnv(
      JSON.stringify({ "space-scoped": [spaceApp, spaceDocs, spaceSite] }),
    );
    const scopedRoots = workspaceRootsForSpace("space-scoped", sharedRoots, rootsBySpace);

    rmSync(path.join(spaceApp, ".git"), { recursive: true, force: true });
    createSampleGitRepo(spaceApp, "nested");
    renameSync(spaceDocs, path.join(spaceDir, "docs-moved"));
    symlinkSync(elsewhere, spaceDocs);
    rmSync(spaceSite, { recursive: true, force: true });

    expect(await listAuthorizedRepositories(scopedRoots)).toEqual([]);
    // A shared root still reads a folder of checkouts.
    const sharedParent = await listAuthorizedRepositories(parseWorkspaceRootsFromEnv(spaceApp));
    expect(sharedParent.map((repo) => [repo.repositoryKey, repo.canonicalPath])).toEqual([
      ["app/nested", path.join(spaceApp, "nested")],
    ]);
  });

  it("stops on a per-Space setting that is malformed or names anything but a Git checkout", () => {
    const parentDir = makeTempDir("rakazo-parent-");
    createSampleGitRepo(parentDir, "app");
    expect(parseWorkspaceRootsBySpaceFromEnv(" ").size).toBe(0);
    for (const rawValue of [
      "not json",
      "[]",
      JSON.stringify({ "space-a": "/srv/app" }),
      JSON.stringify({ "space-a": ["relative/app"] }),
      JSON.stringify({ "space-a": [parentDir] }),
      JSON.stringify({ "space-a": [path.join(parentDir, "missing")] }),
    ]) {
      expect(() => parseWorkspaceRootsBySpaceFromEnv(rawValue)).toThrow(
        /RAKAZO_WORKSPACE_ROOTS_BY_SPACE/,
      );
    }
  });
});
