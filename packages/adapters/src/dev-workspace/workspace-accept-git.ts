import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DevTaskCandidate } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { execGit, execGitWithoutOutput, gitEnvWithoutConfigHooks } from "./workspace-git.js";
import { safeGitArgs, safeGitEnv } from "./workspace-security.js";

const execFileAsync = promisify(execFile);

// A partial clone would fetch a missing object through a program its config names.
// protocol.<name>.allow in repo config overrides -c protocol.allow=never, so empty
// GIT_ALLOW_PROTOCOL and set GIT_NO_LAZY_FETCH as well.
const NO_FETCH = ["-c", "protocol.allow=never"];
const NO_FETCH_ENV = { GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" };

type GitOptions = Parameters<typeof execGit>[2];

function withoutFetch(args: string[], options: GitOptions): [string[], GitOptions] {
  const extraEnv = { ...NO_FETCH_ENV, ...options?.extraEnv };
  return [[...NO_FETCH, ...args], { ...options, extraEnv }];
}

function acceptGit(repoPath: string, args: string[], options?: GitOptions) {
  return execGit(repoPath, ...withoutFetch(args, options));
}

function acceptGitWithoutOutput(repoPath: string, args: string[], options?: GitOptions) {
  return execGitWithoutOutput(repoPath, ...withoutFetch(args, options));
}

const BRANCH_NAMESPACE = "refs/heads/rakazo";
const MAX_BLOB_BYTES = 64 * 1024 * 1024;
const REF_TX_TIMEOUT_MS = 20_000;

function acceptedCommitIdentity(botName: string): { name: string; email: string } {
  // Stricter than Git, which refuses a name that is empty or only spaces, angle brackets and such.
  const name = /[\p{L}\p{N}]/u.test(botName) ? botName : "Rakazo agent";
  return { name, email: "bot@rakazo.invalid" };
}

function notReproducible(): ClientError {
  return new ClientError(
    "CONFLICT",
    "This change cannot be rebuilt exactly from its saved diff, so nothing was accepted. Binary files, text that is not UTF-8 and converted line endings are not supported. To keep the change, redo it in your repository.",
  );
}

export async function assertNotSparse(worktreePath: string | null, signal?: AbortSignal) {
  if (!worktreePath || !existsSync(path.join(worktreePath, ".git"))) return;
  const args = ["config", "--type=bool", "--default=false", "core.sparseCheckout"];
  const { stdout } = await acceptGit(worktreePath, args, { signal });
  if (stdout.trim() !== "true") return;
  throw new ClientError(
    "CONFLICT",
    "Accept does not support a repository that uses sparse checkout, so nothing was accepted. To keep the change, make it yourself in your repository, using the diff as a guide.",
  );
}

async function digestTree(repoPath: string, base: string, tree: string, signal?: AbortSignal) {
  const args = ["diff-tree", "-r", "-z", "--no-renames", base, tree];
  const { stdout } = await acceptGit(repoPath, args, { signal });
  // Records alternate ":<old mode> <new mode> <old id> <new id> <status>" and the path.
  const fields = stdout.split("\0");
  const changes = new Map<string, { mode: string; oid: string }>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [, mode, , oid] = fields[index]!.split(" ");
    changes.set(fields[index + 1]!, { mode: mode!, oid: oid! });
  }

  const hash = createHash("sha256");
  hash.update(`base:${base}\n`);
  for (const relPath of [...changes.keys()].sort()) {
    const { mode, oid } = changes.get(relPath)!;
    const isFile = mode === "100644" || mode === "100755";
    if (!isFile && mode !== "120000") {
      hash.update(`deleted:${relPath}\n`);
      continue;
    }
    signal?.throwIfAborted();
    const { stdout: bytes } = await execFileAsync(
      "git",
      safeGitArgs(repoPath, [...NO_FETCH, "cat-file", "blob", oid]),
      {
        env: safeGitEnv(NO_FETCH_ENV),
        encoding: "buffer",
        timeout: 20_000,
        maxBuffer: MAX_BLOB_BYTES,
        signal,
      },
    );
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    hash.update(`${isFile ? "present" : "symlink"}:${relPath}:${contentHash}\n`);
  }
  return hash.digest("hex");
}

export async function buildAcceptedCommit(input: {
  repoPath: string;
  baseCommit: string;
  patchText: string;
  treeDigest: string;
  treeId: string | null;
  title: string;
  botName: string;
  date: Date;
  signal?: AbortSignal;
}): Promise<string> {
  if (!input.patchText) {
    throw new ClientError(
      "CONFLICT",
      "This change has no file differences, so there is nothing to accept.",
    );
  }
  if (!input.treeId) {
    throw new ClientError(
      "CONFLICT",
      "This change was saved by an older version of Rakazo, which did not record its exact files, so it cannot be accepted. Ask for the change to be made again, then accept it.",
    );
  }
  const scratch = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-accept-"));
  try {
    const patchFile = path.join(scratch, "candidate.patch");
    writeFileSync(patchFile, input.patchText, "utf8");
    const { signal } = input;
    const scratchIndex = { extraEnv: { GIT_INDEX_FILE: path.join(scratch, "index") }, signal };
    await acceptGitWithoutOutput(input.repoPath, ["read-tree", input.baseCommit], scratchIndex);
    const apply = ["apply", "--cached", "--whitespace=nowarn", patchFile];
    await acceptGitWithoutOutput(input.repoPath, apply, scratchIndex).catch(
      (error: { code?: unknown }) => {
        throw typeof error.code === "number" ? notReproducible() : error;
      },
    );
    const { stdout: treeOutput } = await acceptGit(input.repoPath, ["write-tree"], scratchIndex);
    const tree = treeOutput.trim();
    if (
      tree !== input.treeId ||
      (await digestTree(input.repoPath, input.baseCommit, tree, signal)) !== input.treeDigest
    ) {
      throw notReproducible();
    }

    const identity = acceptedCommitIdentity(input.botName);
    const date = `@${Math.floor(input.date.getTime() / 1000)} +0000`;
    const subject = input.title.replace(/\s+/g, " ").trim();
    const { stdout: commit } = await acceptGit(
      input.repoPath,
      [
        // The repository's own i18n.commitEncoding would otherwise change the commit.
        "-c",
        "i18n.commitEncoding=UTF-8",
        "commit-tree",
        "--no-gpg-sign",
        tree,
        "-p",
        input.baseCommit,
        "-m",
        subject,
      ],
      {
        extraEnv: {
          GIT_AUTHOR_NAME: identity.name,
          GIT_AUTHOR_EMAIL: identity.email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: identity.name,
          GIT_COMMITTER_EMAIL: identity.email,
          GIT_COMMITTER_DATE: date,
        },
        signal,
      },
    );
    return commit.trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function assertAcceptedBranchName(ref: string): void {
  if (!ref.startsWith(`${BRANCH_NAMESPACE}/`)) {
    throw new Error(`Accept only writes branches under rakazo/, not "${ref}".`);
  }
}

export function acceptedBranchName(titleSlug: string, candidateId: string): string {
  const token = createHash("sha256").update(candidateId).digest("hex").slice(0, 8);
  return `${BRANCH_NAMESPACE}/${titleSlug.replace(/-+$/, "") || "task"}-${token}`;
}

export async function isAcceptedCommitIntact(input: {
  repoPath: string;
  commit: string;
  treeId: string | null;
  baseCommit: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { repoPath, commit, signal } = input;
  let text: string;
  try {
    text = (await acceptGit(repoPath, ["cat-file", "commit", commit], { signal })).stdout;
  } catch (error) {
    if (gitRefused(error)) return false;
    throw error;
  }
  const header = text.slice(0, text.indexOf("\n\n")).split("\n");
  const parents = header.filter((line) => line.startsWith("parent "));
  return (
    header[0] === `tree ${input.treeId}` &&
    parents.length === 1 &&
    parents[0] === `parent ${input.baseCommit}`
  );
}

function gitRefused(error: unknown): boolean {
  return typeof (error as { code?: unknown }).code === "number";
}

async function gitSucceeds(repoPath: string, args: string[], signal?: AbortSignal) {
  try {
    await acceptGitWithoutOutput(repoPath, args, { signal });
    return true;
  } catch (error) {
    if (gitRefused(error)) return false;
    throw error;
  }
}

export type Branches = Array<{ name: string; commit: string; symbolic: boolean }>;

/** Broken and dangling refs are not listed. */
export async function readBranches(repoPath: string, signal?: AbortSignal): Promise<Branches> {
  const format = "--format=%(refname)%00%(objectname)%00%(symref)";
  const { stdout } = await acceptGit(repoPath, ["for-each-ref", format, "refs/heads"], {
    signal,
  });
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, commit, symref] = line.split("\0");
      return { name: name!, commit: commit!, symbolic: Boolean(symref) };
    });
}

/** Whether anything, a dangling symbolic ref included, sits at exactly this name. */
async function refExists(repoPath: string, ref: string, signal?: AbortSignal): Promise<boolean> {
  return (
    (await gitSucceeds(repoPath, ["symbolic-ref", "-q", ref], signal)) ||
    (await gitSucceeds(repoPath, ["rev-parse", "--verify", "-q", ref], signal))
  );
}

/**
 * A ref name as a case-insensitive, normalization-insensitive file system might see it, erring
 * towards a match: two names that fold alike could be the same file on some machine.
 */
function foldRefName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .toUpperCase()
    .toLowerCase()
    .normalize("NFKC")
    .split("/")
    .map((part) => part.replace(/\.+$/, ""))
    .join("/");
}

function refNamesCollide(a: string, b: string): boolean {
  const [x, y] = [foldRefName(a), foldRefName(b)];
  if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return true;
  // On a case-insensitive disk, Git stores rakazo/<name> inside an existing differently cased folder.
  const ns = `${BRANCH_NAMESPACE}/`;
  const foldedNs = `${foldRefName(BRANCH_NAMESPACE)}/`;
  if (b.startsWith(ns) && x.startsWith(foldedNs) && !a.startsWith(ns)) return true;
  if (a.startsWith(ns) && y.startsWith(foldedNs) && !b.startsWith(ns)) return true;
  return false;
}

async function isCaseInsensitiveRepo(repoPath: string, signal?: AbortSignal): Promise<boolean> {
  const { stdout } = await acceptGit(
    repoPath,
    ["config", "--type=bool", "--default=false", "core.ignorecase"],
    { signal },
  );
  return stdout.trim() === "true";
}

async function checkedOutBranches(repoPath: string, signal?: AbortSignal): Promise<string[]> {
  const args = ["worktree", "list", "--porcelain", "-z"];
  const { stdout } = await acceptGit(repoPath, args, { signal });
  return stdout
    .split("\0")
    .filter((line) => line.startsWith("branch "))
    .map((line) => line.slice("branch ".length));
}

function ifPresent<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function gitCommonDir(repoPath: string, signal?: AbortSignal): Promise<string> {
  const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const { stdout } = await acceptGit(repoPath, args, { signal });
  return stdout.trim();
}

function findVariantNamespaceFolder(commonDir: string): string | null {
  const headsDir = path.join(commonDir, "refs", "heads");
  const entries = ifPresent(() => readdirSync(headsDir)) ?? [];
  const folded = foldRefName("rakazo");
  return entries.find((entry) => entry !== "rakazo" && foldRefName(entry) === folded) ?? null;
}

// Any rebase, am session or bisect in any checkout counts, whatever branch it names: a rebase
// can hold branches it will update in state this code does not read, such as --update-refs.
async function rebaseOrBisectInProgress(repoPath: string, signal?: AbortSignal): Promise<boolean> {
  const commonDir = await gitCommonDir(repoPath, signal);
  const linked = path.join(commonDir, "worktrees");
  const adminDirs = [
    commonDir,
    ...(ifPresent(() => readdirSync(linked)) ?? []).map((id) => path.join(linked, id)),
  ];
  return adminDirs.some((dir) =>
    ["rebase-merge", "rebase-apply", "BISECT_START"].some(
      (name) => ifPresent(() => lstatSync(path.join(dir, name))) !== null,
    ),
  );
}

export async function isCommitAncestor(
  repoPath: string,
  ancestor: string,
  descendant: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return gitSucceeds(repoPath, ["merge-base", "--is-ancestor", ancestor, descendant], signal);
}

export function readAcceptedBranch(input: {
  branches: Branches;
  ref: string;
  commit: string;
  accepted: boolean;
}): NonNullable<DevTaskCandidate["acceptedRefState"]> | "unrelated" {
  const found = input.branches.find((branch) => branch.name === input.ref);
  if (!found) return "gone";
  if (!found.symbolic && found.commit === input.commit) return "present";
  return input.accepted ? "moved" : "unrelated";
}

function inTheWay(blocking: string, ref: string): ClientError {
  const blocker = blocking.replace("refs/heads/", "");
  const target = ref.replace("refs/heads/", "");
  return new ClientError(
    "CONFLICT",
    blocker === target
      ? `Branch "${target}" is in the way, so nothing was accepted. Rename it, then accept again.`
      : `Branch "${blocker}" is in the way of this change's branch "${target}", so nothing was accepted. Rename it, then accept again.`,
  );
}

async function findBlockingError(
  repoPath: string,
  branches: Branches,
  ref: string,
  signal?: AbortSignal,
  ignoreRefAtCommit?: string,
): Promise<ClientError | null> {
  const candidates = [
    ...branches.map((branch) => branch.name),
    ...(await checkedOutBranches(repoPath, signal)),
  ];
  const blocking = candidates.find((name) => {
    if (ignoreRefAtCommit && name === ref) {
      const found = branches.find((branch) => branch.name === ref);
      if (found && !found.symbolic && found.commit === ignoreRefAtCommit) return false;
    }
    return refNamesCollide(name, ref);
  });
  if (blocking) return inTheWay(blocking, ref);
  if (!ignoreRefAtCommit && (await refExists(repoPath, ref, signal))) {
    return inTheWay(ref, ref);
  }
  const commonDir = await gitCommonDir(repoPath, signal);
  const variantFolder = findVariantNamespaceFolder(commonDir);
  if (variantFolder) {
    return new ClientError(
      "CONFLICT",
      `A branch folder named "${variantFolder}" is in the way of this change's branch "${ref.replace("refs/heads/", "")}", so nothing was accepted. Remove or rename it, then accept again.`,
    );
  }
  return null;
}

export async function assertNameFree(
  repoPath: string,
  branches: Branches,
  ref: string,
  signal?: AbortSignal,
): Promise<void> {
  const error = await findBlockingError(repoPath, branches, ref, signal);
  if (error) throw error;
}

function killChild(child: ReturnType<typeof spawn>) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 500);
  timer.unref();
  child.once("exit", () => clearTimeout(timer));
}

async function abortChild(child: ReturnType<typeof spawn>, exited: Promise<number | null>) {
  if (!child.stdin?.destroyed && child.stdin?.writable) {
    child.stdin.write("abort\n");
    child.stdin.end();
  }
  const killer = setTimeout(() => killChild(child), 2_000);
  killer.unref();
  try {
    await exited;
  } finally {
    clearTimeout(killer);
  }
}

async function withPreparedRefTransaction(
  input: {
    repoPath: string;
    ref: string;
    command: string;
    reflogMessage?: string;
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
  },
  onPrepared: () => Promise<void>,
): Promise<{ prepared: true } | { prepared: false; stderr: string }> {
  assertAcceptedBranchName(input.ref);
  if (/[\s\0]/.test(input.ref)) {
    throw new Error(`Ref name "${input.ref}" contains whitespace or NUL.`);
  }
  const env = await gitEnvWithoutConfigHooks(
    input.repoPath,
    { ...NO_FETCH_ENV, ...input.extraEnv },
    REF_TX_TIMEOUT_MS,
    input.signal,
  );
  input.signal?.throwIfAborted();
  const args = [
    ...NO_FETCH,
    "update-ref",
    "--no-deref",
    ...(input.reflogMessage ? ["--create-reflog", "-m", input.reflogMessage] : []),
    "--stdin",
  ];
  const child = spawn("git", safeGitArgs(input.repoPath, args), {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let onStdout: (() => void) | null = null;
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    onStdout?.();
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });

  const prepared = await new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      onStdout = null;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      finish(() => {
        void bestEffort("abort git update-ref transaction", abortChild(child, exited));
        killChild(child);
        reject(input.signal!.reason);
      });
    };
    const timer = setTimeout(() => {
      finish(() => {
        void bestEffort("abort timed-out git update-ref transaction", abortChild(child, exited));
        killChild(child);
        reject(new Error(`git update-ref prepare timed out for "${input.ref}".`));
      });
    }, REF_TX_TIMEOUT_MS);
    input.signal?.addEventListener("abort", onAbort, { once: true });
    onStdout = () => {
      if (/(?:^|\n)prepare: ok\r?\n/.test(stdout)) finish(() => resolve(true));
    };
    exited.then(
      () => finish(() => resolve(false)),
      (error) => finish(() => reject(error)),
    );
    child.stdin.write(`start\n${input.command}\nprepare\n`);
  });

  if (!prepared) return { prepared: false, stderr };

  try {
    await onPrepared();
  } catch (error) {
    await bestEffort("abort prepared git update-ref transaction", abortChild(child, exited));
    throw error;
  }

  const commitTimer = setTimeout(() => killChild(child), REF_TX_TIMEOUT_MS);
  commitTimer.unref();
  try {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write("commit\n");
      child.stdin.end();
    }
    const code = await exited;
    if (code !== 0 || !/(?:^|\n)commit: ok\r?\n/.test(stdout)) {
      throw new Error(
        `Git could not commit branch update for "${input.ref}": ${stderr.trim() || stdout.trim() || `exit ${code}`}`,
      );
    }
  } finally {
    clearTimeout(commitTimer);
  }
  return { prepared: true };
}

export async function placeAcceptedBranch(
  input: {
    repoPath: string;
    branches: Branches;
    ref: string;
    commit: string;
    candidateId: string;
    botName: string;
    signal?: AbortSignal;
  },
  onPrepared: () => Promise<void>,
): Promise<void> {
  assertAcceptedBranchName(input.ref);
  const { repoPath, ref, commit, signal } = input;
  const branch = ref.replace("refs/heads/", "");
  const createFailed = () =>
    new ClientError(
      "CONFLICT",
      `Git could not create branch "${branch}", so nothing was accepted. Accept again, or run this to see why: git branch ${branch} ${commit}`,
    );

  const state = readAcceptedBranch({ branches: input.branches, ref, commit, accepted: false });
  if (state === "unrelated") throw inTheWay(ref, ref);
  if (state === "gone") {
    await assertNameFree(repoPath, input.branches, ref, signal);
    await acceptGitWithoutOutput(repoPath, ["check-ref-format", ref], { signal });
    // The reflog records a committer, which would otherwise be guessed from the machine.
    const identity = acceptedCommitIdentity(input.botName);
    const tx = await withPreparedRefTransaction(
      {
        repoPath,
        ref,
        command: `create ${ref} ${commit}`,
        reflogMessage: `rakazo: accepted candidate ${input.candidateId}`,
        extraEnv: {
          GIT_COMMITTER_NAME: identity.name,
          GIT_COMMITTER_EMAIL: identity.email,
        },
        signal,
      },
      onPrepared,
    );
    if (tx.prepared) return;
    const fresh = await readBranches(repoPath, signal);
    const blockingError = await findBlockingError(repoPath, fresh, ref, signal, commit);
    if (blockingError) throw blockingError;
    throw createFailed();
  }

  await acceptGitWithoutOutput(repoPath, ["check-ref-format", ref], { signal });
  const tx = await withPreparedRefTransaction(
    { repoPath, ref, command: `verify ${ref} ${commit}`, signal },
    onPrepared,
  );
  if (tx.prepared) return;
  const fresh = await readBranches(repoPath, signal);
  if (readAcceptedBranch({ branches: fresh, ref, commit, accepted: false }) === "unrelated") {
    throw inTheWay(ref, ref);
  }
  throw createFailed();
}

export async function deleteAcceptedBranch(
  input: {
    repoPath: string;
    ref: string;
    commit: string;
    accepted: boolean;
    signal?: AbortSignal;
  },
  onPrepared: () => Promise<void>,
): Promise<"deleted" | "already_gone" | false> {
  assertAcceptedBranchName(input.ref);
  const { repoPath, ref, commit, accepted, signal } = input;
  const branch = ref.replace("refs/heads/", "");
  const movedError = () =>
    new ClientError(
      "CONFLICT",
      `Branch "${branch}" has moved since it was accepted, so it was left in place. Delete it yourself if you no longer want it, then undo again.`,
    );
  const lockError = () =>
    new ClientError(
      "CONFLICT",
      `Git could not delete branch "${branch}", so it was left in place. Undo again.`,
    );

  const readState = async () =>
    readAcceptedBranch({
      branches: await readBranches(repoPath, signal),
      ref,
      commit,
      accepted,
    });
  let state = await readState();
  if (state === "present") {
    const checkedOut = await checkedOutBranches(repoPath, signal);
    const ignoreCase = await isCaseInsensitiveRepo(repoPath, signal);
    const held = checkedOut.find((name) =>
      ignoreCase ? foldRefName(name) === foldRefName(ref) : name === ref,
    );
    if (held) {
      throw new ClientError(
        "CONFLICT",
        `Branch "${held.replace("refs/heads/", "")}" is checked out, so branch "${branch}" was left in place. Switch that working tree to another branch, then undo again.`,
      );
    }
    if (await rebaseOrBisectInProgress(repoPath, signal)) {
      throw new ClientError(
        "CONFLICT",
        `A rebase, "git am" or bisect is in progress in this repository, so branch "${branch}" was left in place. Finish or abort it, then undo again.`,
      );
    }
    const tx = await withPreparedRefTransaction(
      { repoPath, ref, command: `delete ${ref} ${commit}`, signal },
      onPrepared,
    );
    if (tx.prepared) return "deleted";
    state = await readState();
    if (state === "present") throw lockError();
    if (state !== "gone") throw movedError();
  }
  if (!accepted) return false;
  if (state !== "gone") throw movedError();
  const tx = await withPreparedRefTransaction(
    { repoPath, ref, command: `verify ${ref} ${"0".repeat(commit.length)}`, signal },
    onPrepared,
  );
  if (tx.prepared) return "already_gone";
  state = await readState();
  if (state === "moved" || state === "unrelated") throw movedError();
  throw lockError();
}
