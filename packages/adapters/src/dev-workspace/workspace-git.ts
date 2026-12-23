import type { PromiseWithChild } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { DevCandidateFile, DevFeedbackSide } from "@rakazo/contracts";
import { parseDevDiffLines } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import {
  assertNoCredentialsInText,
  assertPathInWriteScope,
  assertSafeGitRef,
  isSensitiveRelativePath,
  normalizeRepoRelativePath,
  redactWorkspaceText,
  resolveContainedPath,
  safeGitArgs,
  safeGitEnv,
} from "./workspace-security.js";

const execFileAsync = promisify(execFile);

const MAX_READ_BYTES = 128_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_MATCHES = 80;
const MAX_PATCH_BYTES = 1_500_000;

export interface FileRollbackState {
  absolutePath: string;
  existed: boolean;
  originalBytes?: Buffer;
  originalMode?: number;
  createdDirs: string[];
}

export interface CleanArchiveEntry {
  path: string;
  mode: number;
  oid: string;
}

function lstatIfPresent(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readRegularFileBytesNoFollow(absolutePath: string, maxBytes?: number): Buffer {
  const fd = openSync(absolutePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      throw new ClientError("FORBIDDEN", "Only regular files may be read inside a task workspace.");
    }
    if (maxBytes !== undefined && fileStat.size > maxBytes) {
      throw new ClientError("BAD_REQUEST", "File exceeds the workspace read limit.");
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeRegularFileBytesNoFollow(
  absolutePath: string,
  content: Buffer | string,
  mode = 0o644,
): void {
  const fd = openSync(
    absolutePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
    mode,
  );
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/**
 * If this process stalls past the timeout, Node drops the output it has not read yet, but still
 * reports success when Git had already exited 0. `child.killed` can stay false in that case.
 */
async function withCompleteOutput<T>(running: PromiseWithChild<T>): Promise<T> {
  const result = await running;
  if (running.child.stdout?.readableAborted) {
    throw new Error("Git timed out before Rakazo read all of its output.");
  }
  return result;
}

export async function gitEnvWithoutConfigHooks(
  repoOrWorktreePath: string,
  extraEnv: Record<string, string> | undefined,
  timeout: number,
  signal?: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  const env = safeGitEnv(extraEnv);
  const pattern = "^hook\\..*\\.(command|event)$";
  signal?.throwIfAborted();
  const listed = await withCompleteOutput(
    execFileAsync(
      "git",
      safeGitArgs(repoOrWorktreePath, ["config", "-z", "--name-only", "--get-regexp", pattern]),
      // Under C.UTF-8, glibc's regex engine skips non-UTF-8 bytes in `.`, hiding Latin-1 hook names.
      { env: { ...env, LC_ALL: "C", LANG: "C" }, timeout, signal, encoding: "buffer" },
    ),
  ).catch((error: { code?: unknown }) => {
    if (error.code === 1) return { stdout: Buffer.alloc(0) }; // Nothing matched.
    throw error;
  });
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(listed.stdout);
  } catch (error) {
    if (error instanceof TypeError) {
      throw new ClientError(
        "CONFLICT",
        "This repository declares a Git hook whose name is not valid UTF-8, so Rakazo cannot disable it safely.",
      );
    }
    throw error;
  }
  const keys = decoded.split("\0").filter(Boolean);
  const names = [...new Set(keys.map((key) => key.slice("hook.".length, key.lastIndexOf("."))))];
  env.GIT_CONFIG_COUNT = String(names.length);
  for (const [index, name] of names.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = `hook.${name}.enabled`;
    env[`GIT_CONFIG_VALUE_${index}`] = "false";
  }
  return env;
}

interface GitOptions {
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  literalPathspecs?: boolean;
  signal?: AbortSignal;
}

async function startGit(repoOrWorktreePath: string, args: readonly string[], options: GitOptions) {
  const { signal } = options;
  const timeout = options.timeoutMs ?? 20_000;
  const env = await gitEnvWithoutConfigHooks(repoOrWorktreePath, options.extraEnv, timeout, signal);
  // Node would still start the child for a signal that has already aborted, and only then kill it.
  signal?.throwIfAborted();
  const running = execFileAsync(
    "git",
    safeGitArgs(repoOrWorktreePath, args, { literalPathspecs: options.literalPathspecs }),
    { env, timeout, maxBuffer: 8 * 1024 * 1024, signal },
  );
  return { running };
}

export async function execGit(
  repoOrWorktreePath: string,
  args: readonly string[],
  options: GitOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const { running } = await startGit(repoOrWorktreePath, args, options);
  const { stdout, stderr } = await withCompleteOutput(running);
  return { stdout, stderr };
}

export async function execGitWithoutOutput(
  repoOrWorktreePath: string,
  args: readonly string[],
  options: GitOptions = {},
): Promise<void> {
  const { running } = await startGit(repoOrWorktreePath, args, options);
  await running;
}

async function execGitWithStdin(
  repoOrWorktreePath: string,
  args: readonly string[],
  stdinText: string,
  options: { timeoutMs?: number; extraEnv?: Record<string, string> } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env = await gitEnvWithoutConfigHooks(
    repoOrWorktreePath,
    options.extraEnv,
    options.timeoutMs ?? 15_000,
  );
  return new Promise((resolve, reject) => {
    const child = spawn("git", safeGitArgs(repoOrWorktreePath, args), {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const timeoutHandle = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`git ${args[0] ?? ""} timed out.`));
    }, options.timeoutMs ?? 15_000);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    child.stdin.end(stdinText, "utf8");
  });
}

export async function resolveBaseCommit(repoPath: string, baseRef: string): Promise<string> {
  const safeRef = assertSafeGitRef(baseRef);
  try {
    const { stdout } = await execGit(repoPath, ["rev-parse", "--verify", `${safeRef}^{commit}`]);
    const commit = stdout.trim();
    if (!/^[0-9a-f]{40}$/i.test(commit)) {
      throw new ClientError("BAD_REQUEST", `Reference "${safeRef}" did not resolve to a commit.`);
    }
    return commit;
  } catch (error) {
    if (error instanceof ClientError) throw error;
    throw new ClientError("BAD_REQUEST", `Could not resolve Git base reference "${safeRef}".`);
  }
}

export async function commitDescendsFrom(
  repoPath: string,
  commit: string,
  ancestor: string,
): Promise<boolean> {
  try {
    await execGitWithoutOutput(repoPath, ["merge-base", "--is-ancestor", ancestor, commit]);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

export function taskStateDirectory(stateDir: string, spaceId: string, taskId: string): string {
  const safeSpace = spaceId.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeTask = taskId.replace(/[^A-Za-z0-9_-]/g, "_");
  return path.resolve(stateDir, safeSpace, safeTask);
}

function taskWorktreeDirectory(
  stateDir: string,
  spaceId: string,
  taskId: string,
  generation: number,
): string {
  return path.join(taskStateDirectory(stateDir, spaceId, taskId), `gen-${generation}`);
}

export async function ensureTaskWorktree(input: {
  stateDir: string;
  spaceId: string;
  taskId: string;
  generation: number;
  repoPath: string;
  baseCommit: string;
}): Promise<string> {
  const worktreePath = taskWorktreeDirectory(
    input.stateDir,
    input.spaceId,
    input.taskId,
    input.generation,
  );
  if (lstatIfPresent(path.join(worktreePath, ".git"))) {
    const { stdout } = await execGit(worktreePath, ["rev-parse", "HEAD"]);
    if (stdout.trim() === input.baseCommit) {
      return worktreePath;
    }
    throw new ClientError(
      "CONFLICT",
      "Task workspace HEAD does not match the pinned base commit. Reconcile or reset the workspace.",
    );
  }
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await execGitWithoutOutput(input.repoPath, [
    "worktree",
    "add",
    "--detach",
    worktreePath,
    input.baseCommit,
  ]);
  return worktreePath;
}

export async function removeTaskWorktree(repoPath: string, worktreePath: string): Promise<void> {
  if (!worktreePath || !lstatIfPresent(worktreePath)) return;
  try {
    await execGitWithoutOutput(repoPath, ["worktree", "remove", "--force", worktreePath]);
  } catch {
    rmSync(worktreePath, { recursive: true, force: true });
    await bestEffort("prune git worktrees", execGitWithoutOutput(repoPath, ["worktree", "prune"]));
  }
}

async function assertPathNotGitIgnored(
  worktreePath: string,
  normalizedPath: string,
): Promise<void> {
  const result = await execGitWithStdin(
    worktreePath,
    ["check-ignore", "-q", "--stdin", "-z"],
    `${normalizedPath}\0`,
  );
  if (result.exitCode === 0) {
    throw new ClientError(
      "FORBIDDEN",
      `Path "${normalizedPath}" is ignored by Git and cannot be edited or exported.`,
    );
  }
  if (result.exitCode !== 1) {
    throw new Error(`git check-ignore failed for "${normalizedPath}": ${result.stderr.trim()}`);
  }
}

export async function listWorkspaceFiles(input: {
  repoPath: string;
  worktreePath?: string | null;
  baseCommit: string;
  prefix?: string;
}): Promise<string[]> {
  const normalizedPrefix = input.prefix?.trim()
    ? normalizeRepoRelativePath(input.prefix.trim())
    : "";
  if (input.worktreePath && lstatIfPresent(input.worktreePath)) {
    const { stdout } = await execGit(
      input.worktreePath,
      [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        ...(normalizedPrefix ? ["--", normalizedPrefix] : []),
      ],
      { literalPathspecs: true },
    );
    return stdout
      .split("\0")
      .filter((entry) => entry.length > 0 && !isSensitiveRelativePath(entry))
      .slice(0, MAX_LIST_ENTRIES);
  }
  const { stdout } = await execGit(
    input.repoPath,
    [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      input.baseCommit,
      ...(normalizedPrefix ? ["--", normalizedPrefix] : []),
    ],
    { literalPathspecs: true },
  );
  return stdout
    .split("\0")
    .filter((entry) => entry.length > 0 && !isSensitiveRelativePath(entry))
    .slice(0, MAX_LIST_ENTRIES);
}

async function assertRegularCommitBlob(
  repoPath: string,
  baseCommit: string,
  normalizedPath: string,
): Promise<void> {
  const segments = normalizedPath.split("/");
  const prefixes: string[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    prefixes.push(segments.slice(0, index + 1).join("/"));
  }
  const { stdout } = await execGit(repoPath, ["ls-tree", "-z", baseCommit, "--", ...prefixes], {
    literalPathspecs: true,
  });
  const modeByPath = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) continue;
    const mode = record.slice(0, record.indexOf(" "));
    const entryPath = record.slice(tabIndex + 1);
    modeByPath.set(entryPath, mode);
  }
  for (const prefix of prefixes) {
    if (modeByPath.get(prefix) === "120000") {
      throw new ClientError(
        "FORBIDDEN",
        `Symlink traversal is not allowed in task workspaces ("${normalizedPath}").`,
      );
    }
  }
  const leafMode = modeByPath.get(normalizedPath);
  if (!leafMode) {
    throw new ClientError(
      "NOT_FOUND",
      `File "${normalizedPath}" does not exist at pinned commit ${baseCommit.slice(0, 8)}.`,
    );
  }
  if (leafMode === "040000") {
    throw new ClientError("BAD_REQUEST", `Path "${normalizedPath}" is a directory.`);
  }
  if (leafMode !== "100644" && leafMode !== "100755") {
    throw new ClientError("FORBIDDEN", `Path "${normalizedPath}" is not a regular file.`);
  }
}

export async function readWorkspaceFile(input: {
  repoPath: string;
  worktreePath?: string | null;
  baseCommit: string;
  relativePath: string;
  startLine?: number;
  endLine?: number;
  extraSecrets?: readonly string[];
}): Promise<{ path: string; content: string; totalLines: number; truncated: boolean }> {
  const normalizedPath = normalizeRepoRelativePath(input.relativePath);
  let rawContent: string;
  if (input.worktreePath && lstatIfPresent(input.worktreePath)) {
    const { absolutePath } = resolveContainedPath(input.worktreePath, normalizedPath, {
      requireExists: true,
    });
    rawContent = readRegularFileBytesNoFollow(absolutePath, MAX_READ_BYTES * 4).toString("utf8");
  } else {
    await assertRegularCommitBlob(input.repoPath, input.baseCommit, normalizedPath);
    try {
      const { stdout } = await execGit(input.repoPath, [
        "show",
        `${input.baseCommit}:${normalizedPath}`,
      ]);
      rawContent = stdout;
    } catch {
      throw new ClientError(
        "NOT_FOUND",
        `File "${normalizedPath}" does not exist at pinned commit ${input.baseCommit.slice(0, 8)}.`,
      );
    }
  }
  const safeContent = redactWorkspaceText(rawContent, input.extraSecrets);
  const lines = safeContent.split("\n");
  const from = Math.max(1, input.startLine ?? 1);
  const to = Math.min(lines.length, input.endLine ?? lines.length);
  const sliced = lines.slice(from - 1, to).join("\n");
  const truncated = Buffer.byteLength(sliced, "utf8") > MAX_READ_BYTES;
  const bounded = truncated ? sliced.slice(0, MAX_READ_BYTES) : sliced;
  return {
    path: normalizedPath,
    content: bounded,
    totalLines: lines.length,
    truncated,
  };
}

export async function searchWorkspaceFiles(input: {
  repoPath: string;
  worktreePath?: string | null;
  baseCommit: string;
  query: string;
  prefix?: string;
  extraSecrets?: readonly string[];
}): Promise<Array<{ path: string; line: number; text: string }>> {
  const needle = input.query.trim();
  if (!needle) return [];
  const files = await listWorkspaceFiles({
    repoPath: input.repoPath,
    worktreePath: input.worktreePath,
    baseCommit: input.baseCommit,
    prefix: input.prefix,
  });
  const loweredNeedle = needle.toLowerCase();
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const filePath of files) {
    if (matches.length >= MAX_SEARCH_MATCHES) break;
    let fileText: string;
    try {
      const read = await readWorkspaceFile({
        repoPath: input.repoPath,
        worktreePath: input.worktreePath,
        baseCommit: input.baseCommit,
        relativePath: filePath,
        extraSecrets: input.extraSecrets,
      });
      fileText = read.content;
    } catch {
      continue;
    }
    const lines = fileText.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const lineText = lines[index] ?? "";
      if (lineText.toLowerCase().includes(loweredNeedle)) {
        matches.push({ path: filePath, line: index + 1, text: lineText.slice(0, 300) });
        if (matches.length >= MAX_SEARCH_MATCHES) break;
      }
    }
  }
  return matches;
}

function listMissingParentDirectories(workspaceRoot: string, absolutePath: string): string[] {
  const missingDirs: string[] = [];
  let cursor = path.dirname(absolutePath);
  const canonicalRoot = path.resolve(workspaceRoot);
  while (cursor.length > canonicalRoot.length && cursor.startsWith(`${canonicalRoot}${path.sep}`)) {
    if (lstatIfPresent(cursor)) break;
    missingDirs.push(cursor);
    cursor = path.dirname(cursor);
  }
  return missingDirs;
}

function captureFileRollbackState(worktreePath: string, absolutePath: string): FileRollbackState {
  const existingStat = lstatIfPresent(absolutePath);
  if (existingStat) {
    return {
      absolutePath,
      existed: true,
      originalBytes: readRegularFileBytesNoFollow(absolutePath),
      originalMode: existingStat.mode & 0o777,
      createdDirs: [],
    };
  }
  return {
    absolutePath,
    existed: false,
    createdDirs: listMissingParentDirectories(worktreePath, absolutePath),
  };
}

export function restoreFileRollbackState(rollback: FileRollbackState): void {
  if (rollback.existed && rollback.originalBytes !== undefined) {
    mkdirSync(path.dirname(rollback.absolutePath), { recursive: true });
    writeRegularFileBytesNoFollow(
      rollback.absolutePath,
      rollback.originalBytes,
      rollback.originalMode ?? 0o644,
    );
    return;
  }
  const currentStat = lstatIfPresent(rollback.absolutePath);
  if (currentStat?.isFile()) {
    unlinkSync(rollback.absolutePath);
  }
  for (const dirPath of rollback.createdDirs) {
    const dirStat = lstatIfPresent(dirPath);
    if (!dirStat?.isDirectory()) continue;
    if (readdirSync(dirPath).length === 0) {
      rmdirSync(dirPath);
    }
  }
}

export async function applyWorkspaceFileEdit(input: {
  worktreePath: string;
  relativePath: string;
  writeScope: readonly string[];
  content?: string;
  deleteFile?: boolean;
  extraSecrets?: readonly string[];
}): Promise<{
  normalizedPath: string;
  action: "written" | "deleted";
  rollback: FileRollbackState;
}> {
  const normalizedPath = normalizeRepoRelativePath(input.relativePath);
  assertPathInWriteScope(normalizedPath, input.writeScope);
  const { absolutePath } = resolveContainedPath(input.worktreePath, normalizedPath, {
    requireExists: Boolean(input.deleteFile),
  });
  await assertPathNotGitIgnored(input.worktreePath, normalizedPath);

  if (input.deleteFile) {
    const rollback = captureFileRollbackState(input.worktreePath, absolutePath);
    unlinkSync(absolutePath);
    return { normalizedPath, action: "deleted", rollback };
  }
  if (typeof input.content !== "string") {
    throw new ClientError("BAD_REQUEST", "File content is required when writing a file.");
  }
  assertNoCredentialsInText(input.content, input.extraSecrets);
  const rollback = captureFileRollbackState(input.worktreePath, absolutePath);
  try {
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeRegularFileBytesNoFollow(absolutePath, input.content, rollback.originalMode ?? 0o644);
  } catch (error) {
    restoreFileRollbackState(rollback);
    throw error;
  }
  return { normalizedPath, action: "written", rollback };
}

/** Git writes a path holding `"`, `\` or a control character as a C string, even with quotePath off. */
function unquoteGitPath(written: string): string {
  if (!written.startsWith('"')) return written;
  return written.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_escape, code: string) => {
    // Characters 7 to 13 are written \a \b \t \n \v \f \r.
    const control = "abtnvfr".indexOf(code);
    if (control !== -1) return String.fromCharCode(7 + control);
    return code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : code;
  });
}

/** A rename has a line for each path. Any other header holds one path twice: `a/x b/x`. */
function patchSectionPaths(lines: readonly string[]): { oldPath: string; newPath: string } | null {
  const textAfter = (label: string) =>
    lines.find((line) => line.startsWith(label))?.slice(label.length);
  const from = textAfter("rename from ");
  const to = textAfter("rename to ");
  if (from && to) return { oldPath: unquoteGitPath(from), newPath: unquoteGitPath(to) };

  const header = (lines[0] ?? "").slice("diff --git ".length);
  const middle = (header.length - 1) / 2;
  const oldName = unquoteGitPath(header.slice(0, middle));
  const newName = unquoteGitPath(header.slice(middle + 1));
  const samePath = newName.slice("b/".length);
  if (oldName !== `a/${samePath}` || newName !== `b/${samePath}`) return null;
  return { oldPath: samePath, newPath: samePath };
}

function parseUnifiedPatchFiles(patchText: string): DevCandidateFile[] {
  if (!patchText.trim()) return [];
  // With the m flag, ^ would also match after a carriage return inside a file's text.
  const sections = patchText.split(/(?<=^|\n)diff --git /).filter(Boolean);
  const files: DevCandidateFile[] = [];
  for (const section of sections) {
    const fullPatch = `diff --git ${section}`;
    const lines = fullPatch.split("\n");
    const paths = patchSectionPaths(lines);
    if (!paths) continue;
    const { oldPath, newPath } = paths;
    let status: DevCandidateFile["status"] = "modified";
    if (lines.some((line) => line.startsWith("new file mode "))) status = "added";
    else if (lines.some((line) => line.startsWith("deleted file mode "))) status = "deleted";
    else if (lines.some((line) => line.startsWith("rename from "))) status = "renamed";
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("--- ")) deletions += 1;
    }
    files.push({
      path: newPath,
      ...(status === "renamed" ? { oldPath } : {}),
      status,
      additions,
      deletions,
      patch: fullPatch.endsWith("\n") ? fullPatch : `${fullPatch}\n`,
    });
  }
  return files;
}

export function reviewShowsWholePatch(
  changedFiles: readonly DevCandidateFile[],
  patchText: string,
): boolean {
  const names = (files: readonly DevCandidateFile[]) =>
    files.map((file) => [file.oldPath, file.path]);
  return (
    // Git leaves copied lines out after a copy header. A line of file text has a prefix, so never matches.
    !patchText.includes("\ncopy from ") &&
    changedFiles.map((file) => file.patch).join("") === patchText &&
    isDeepStrictEqual(names(changedFiles), names(parseUnifiedPatchFiles(patchText)))
  );
}

function patchTooLarge() {
  return new ClientError(
    "BAD_REQUEST",
    "Workspace diff exceeds the maximum supported candidate patch size.",
  );
}

interface BuiltTempIndexSnapshot {
  tempDir: string;
  tempIndex: string;
  treeDigest: string;
  treeId: string;
  patchText: string;
  changedFiles: DevCandidateFile[];
}

async function buildTempIndexSnapshot(input: {
  worktreePath: string;
  baseCommit: string;
  extraSecrets?: readonly string[];
}): Promise<BuiltTempIndexSnapshot> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-index-"));
  const tempIndex = path.join(tempDir, "index");
  try {
    const extraEnv = { GIT_INDEX_FILE: tempIndex };
    await execGitWithoutOutput(input.worktreePath, ["read-tree", input.baseCommit], { extraEnv });
    const { stdout: statusOutput } = await execGit(
      input.worktreePath,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { extraEnv },
    );
    const changedPaths = new Set<string>();
    const rawEntries = statusOutput.split("\0").filter(Boolean);
    for (let index = 0; index < rawEntries.length; index += 1) {
      const entry = rawEntries[index]!;
      const statusCode = entry.slice(0, 2);
      const entryPath = entry.slice(3);
      if (statusCode.startsWith("R") || statusCode.startsWith("C")) {
        index += 1;
      }
      if (!entryPath || isSensitiveRelativePath(entryPath)) continue;
      changedPaths.add(entryPath);
    }
    for (const relPath of [...changedPaths].sort()) {
      const fullPath = path.join(input.worktreePath, relPath);
      const entryStat = lstatIfPresent(fullPath);
      if (entryStat) {
        await execGitWithoutOutput(input.worktreePath, ["add", "-f", "--", relPath], {
          extraEnv,
          literalPathspecs: true,
        });
      } else {
        await execGitWithoutOutput(
          input.worktreePath,
          ["rm", "--cached", "--ignore-unmatch", "--", relPath],
          {
            extraEnv,
            literalPathspecs: true,
          },
        );
      }
    }
    const { stdout: diffStdout } = await execGit(
      input.worktreePath,
      [
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--find-renames",
        "--unified=3",
        input.baseCommit,
      ],
      { extraEnv },
    );
    if (Buffer.byteLength(diffStdout, "utf8") > MAX_PATCH_BYTES) throw patchTooLarge();
    assertNoCredentialsInText(diffStdout, input.extraSecrets);

    const hash = createHash("sha256");
    hash.update(`base:${input.baseCommit}\n`);
    for (const relPath of [...changedPaths].sort()) {
      const fullPath = path.join(input.worktreePath, relPath);
      const entryStat = lstatIfPresent(fullPath);
      if (entryStat?.isFile()) {
        const fileBytes = readRegularFileBytesNoFollow(fullPath);
        const fileHash = createHash("sha256").update(fileBytes).digest("hex");
        hash.update(`present:${relPath}:${fileHash}\n`);
      } else if (entryStat?.isSymbolicLink()) {
        const linkTarget = readlinkSync(fullPath);
        const linkHash = createHash("sha256").update(linkTarget).digest("hex");
        hash.update(`symlink:${relPath}:${linkHash}\n`);
      } else {
        hash.update(`deleted:${relPath}\n`);
      }
    }
    const treeDigest = hash.digest("hex");
    const { stdout: treeId } = await execGit(input.worktreePath, ["write-tree"], {
      extraEnv,
    });
    const changedFiles = parseUnifiedPatchFiles(diffStdout);
    return {
      tempDir,
      tempIndex,
      treeDigest,
      treeId: treeId.trim(),
      patchText: diffStdout,
      changedFiles,
    };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    // Node stops Git at execGit's `maxBuffer`, before the size check above can run.
    const { code } = error as NodeJS.ErrnoException;
    throw code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? patchTooLarge() : error;
  }
}

export async function captureWorkspaceSnapshot(input: {
  worktreePath: string;
  baseCommit: string;
  extraSecrets?: readonly string[];
}): Promise<{
  treeDigest: string;
  treeId: string;
  patchText: string;
  changedFiles: DevCandidateFile[];
}> {
  const built = await buildTempIndexSnapshot(input);
  try {
    return {
      treeDigest: built.treeDigest,
      treeId: built.treeId,
      patchText: built.patchText,
      changedFiles: built.changedFiles,
    };
  } finally {
    rmSync(built.tempDir, { recursive: true, force: true });
  }
}

export async function prepareCleanCandidateArchiveEntries(input: {
  worktreePath: string;
  baseCommit: string;
  expectedTreeDigest?: string;
  expectedTreeId?: string | null;
  expectedPatchText?: string;
  extraSecrets?: readonly string[];
}): Promise<{
  entries: CleanArchiveEntry[];
  treeDigest: string;
  patchText: string;
  cleanup: () => void;
}> {
  const built = await buildTempIndexSnapshot({
    worktreePath: input.worktreePath,
    baseCommit: input.baseCommit,
    extraSecrets: input.extraSecrets,
  });
  try {
    if (input.expectedTreeDigest !== undefined && built.treeDigest !== input.expectedTreeDigest) {
      throw new ClientError(
        "CONFLICT",
        "Workspace drift detected; cannot run checks against a drifted working tree.",
      );
    }
    if (
      !matchesRecordedPatch(built, {
        treeId: input.expectedTreeId,
        patchText: input.expectedPatchText,
      })
    ) {
      throw new ClientError(
        "CONFLICT",
        "Workspace contents no longer match the recorded candidate export patch.",
      );
    }
    const { stdout } = await execGit(input.worktreePath, ["ls-files", "-s", "-z"], {
      extraEnv: { GIT_INDEX_FILE: built.tempIndex },
    });
    const entries: CleanArchiveEntry[] = [];
    for (const record of stdout.split("\0")) {
      if (!record) continue;
      const tabIndex = record.indexOf("\t");
      if (tabIndex === -1) continue;
      const metaParts = record.slice(0, tabIndex).split(" ");
      const gitMode = metaParts[0];
      const oid = metaParts[1];
      const entryPath = record.slice(tabIndex + 1);
      // Skip symlinks (120000), submodules (160000), sensitive paths, and .git entries.
      if ((gitMode !== "100644" && gitMode !== "100755") || !oid || !entryPath) continue;
      if (isSensitiveRelativePath(entryPath)) continue;
      entries.push({
        path: entryPath,
        mode: gitMode === "100755" ? 0o755 : 0o644,
        oid,
      });
    }
    return {
      entries,
      treeDigest: built.treeDigest,
      patchText: built.patchText,
      cleanup: () => rmSync(built.tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(built.tempDir, { recursive: true, force: true });
    throw error;
  }
}

export function cleanBaseTreeDigest(baseCommit: string): string {
  return createHash("sha256").update(`base:${baseCommit}\n`).digest("hex");
}

export function matchesRecordedTree(
  current: { treeDigest: string; treeId: string },
  recorded: { treeDigest: string; treeId: string | null },
): boolean {
  return (
    current.treeDigest === recorded.treeDigest &&
    (recorded.treeId === null || current.treeId === recorded.treeId)
  );
}

/** Git display settings can reword an unchanged tree's patch, so a recorded tree ID decides. */
export function matchesRecordedPatch(
  current: { treeId: string; patchText: string },
  recorded: { treeId?: string | null; patchText?: string },
): boolean {
  if (recorded.treeId) return current.treeId === recorded.treeId;
  return recorded.patchText === undefined || current.patchText === recorded.patchText;
}

export function verifyLineFeedbackAnchor(input: {
  changedFiles: readonly DevCandidateFile[];
  path: string;
  side: DevFeedbackSide;
  lineStart: number;
  lineEnd: number;
  selectedText: string;
}): void {
  if (input.lineEnd < input.lineStart) {
    throw new ClientError("BAD_REQUEST", "Feedback end line cannot precede start line.");
  }
  const normalizedPath = normalizeRepoRelativePath(input.path);
  const file = input.changedFiles.find((entry) => entry.path === normalizedPath);
  if (!file) {
    throw new ClientError(
      "CONFLICT",
      `File "${normalizedPath}" is not part of the active candidate diff.`,
    );
  }
  const parsedLines = parseDevDiffLines(file.patch);
  const matched = parsedLines.filter((entry) => {
    if (entry.side !== input.side) return false;
    return entry.lineNumber >= input.lineStart && entry.lineNumber <= input.lineEnd;
  });
  if (matched.length === 0) {
    throw new ClientError(
      "CONFLICT",
      `Lines ${input.lineStart}-${input.lineEnd} (${input.side}) do not exist in candidate diff for "${normalizedPath}".`,
    );
  }
  const actualText = matched.map((entry) => entry.text).join("\n");
  if (
    input.selectedText.trim()
      ? !actualText.includes(input.selectedText.trim())
      : actualText !== input.selectedText
  ) {
    throw new ClientError(
      "CONFLICT",
      `Selected text no longer matches candidate lines ${input.lineStart}-${input.lineEnd} in "${normalizedPath}".`,
    );
  }
}
