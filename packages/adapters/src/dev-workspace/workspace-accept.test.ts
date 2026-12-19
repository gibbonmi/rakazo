import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptedBranchNames,
  buildAcceptedCommit,
  configHooksOffEnv,
  deleteAcceptedBranch,
  placeAcceptedBranch,
  readAcceptedRefState,
} from "./workspace-accept-git.js";
import { captureWorkspaceSnapshot, ensureTaskWorktree } from "./workspace-git.js";
import { commitFixture } from "./workspace-git.test-support.js";
import { safeGitEnv } from "./workspace-security.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, args: string[], extra?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    env: safeGitEnv({
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...extra,
    }),
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

const SLUG = "add-a-thing";
const CANDIDATE_ID = "candidate-1";
const BRANCH = `refs/heads/rakazo/${SLUG}`;

/** A person's repository with a task worktree holding one edit, one new file and one deletion. */
async function setup(edit?: (worktree: string) => void) {
  const root = mkdtempSync(path.join(os.tmpdir(), "rakazo-accept-"));
  tempDirs.push(root);
  const repoPath = path.join(root, "repo");
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(path.join(repoPath, "src/a.txt"), "one\ntwo\nthree\n");
  writeFileSync(path.join(repoPath, "src/old.txt"), "remove me\n");
  writeFileSync(path.join(repoPath, "run.sh"), "echo run\n");
  const { head } = commitFixture(repoPath, ["src", "run.sh"]);

  const worktree = await ensureTaskWorktree({
    stateDir: path.join(root, "state"),
    spaceId: "space",
    taskId: "task",
    generation: 1,
    repoPath,
    baseCommit: head,
  });
  if (edit) {
    edit(worktree);
  } else {
    writeFileSync(path.join(worktree, "src/a.txt"), "one\n2\nthree\n");
    writeFileSync(path.join(worktree, "src/new file.txt"), "new, no final newline");
    writeFileSync(path.join(worktree, "src/empty.txt"), "");
    rmSync(path.join(worktree, "src/old.txt"));
    chmodSync(path.join(worktree, "run.sh"), 0o755);
  }
  const snapshot = await captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit: head });
  const candidate = {
    repoPath,
    baseCommit: head,
    patchText: snapshot.patchText,
    treeDigest: snapshot.treeDigest,
    treeId: snapshot.treeId,
    title: "Add a thing",
    botName: "Engineer",
    date: new Date("2026-01-02T03:04:05.678Z"),
  };
  return { root, repoPath, worktree, head, candidate };
}

/** Accept's Git steps; `pending` is an acceptance already recorded, as a retry finds it. */
async function accept(
  candidate: Parameters<typeof buildAcceptedCommit>[0],
  pending?: { ref: string; commit: string },
) {
  const commit = pending?.commit ?? (await buildAcceptedCommit(candidate));
  const recorded: string[] = [];
  const ref = await placeAcceptedBranch({
    repoPath: candidate.repoPath,
    names: acceptedBranchNames(SLUG),
    ref: pending?.ref ?? null,
    commit,
    candidateId: CANDIDATE_ID,
    botName: candidate.botName,
    record: async (name) => {
      recorded.push(name);
    },
  });
  return { commit, ref, recorded };
}

const refs = (repoPath: string) =>
  git(repoPath, ["for-each-ref", "--format=%(refname) %(objectname)"]);

describe("accepting a task change into the person's repository", () => {
  it("creates one commit on the base with exactly the candidate's tree and touches nothing else", async () => {
    const { root, repoPath, worktree, head, candidate } = await setup();
    // The person's own half-finished work, staged and unstaged.
    writeFileSync(path.join(repoPath, "staged.txt"), "staged\n");
    git(repoPath, ["add", "staged.txt"]);
    writeFileSync(path.join(repoPath, "src/a.txt"), "their edit\n");
    const index = readFileSync(path.join(repoPath, ".git/index"));
    const refsBefore = refs(repoPath);

    const { commit, ref } = await accept(candidate);

    expect(ref).toBe(BRANCH);
    expect(refs(repoPath).split("\n")).toEqual(
      [...refsBefore.split("\n"), `${BRANCH} ${commit}`].sort(),
    );
    expect(git(repoPath, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
    expect(git(repoPath, ["rev-parse", "HEAD"])).toBe(head);
    expect(readFileSync(path.join(repoPath, ".git/index"))).toEqual(index);
    expect(readFileSync(path.join(repoPath, "src/a.txt"), "utf8")).toBe("their edit\n");
    expect(existsSync(path.join(repoPath, "src/new file.txt"))).toBe(false);

    const scratchIndex = { GIT_INDEX_FILE: path.join(root, "expected-index") };
    git(worktree, ["add", "-A"], scratchIndex);
    expect(git(repoPath, ["rev-parse", `${commit}^{tree}`])).toBe(
      git(worktree, ["write-tree"], scratchIndex),
    );
    expect(git(repoPath, ["rev-list", "--parents", `${head}..${commit}`])).toBe(
      `${commit} ${head}`,
    );
    expect(git(repoPath, ["log", "-1", "--format=%an <%ae> %at|%cn <%ce> %ct|%B", commit])).toBe(
      "Engineer <bot@rakazo.invalid> 1767323045|Engineer <bot@rakazo.invalid> 1767323045|Add a thing",
    );
    expect(git(repoPath, ["reflog", "show", "--format=%gn <%ge>", BRANCH])).toBe(
      "Engineer <bot@rakazo.invalid>",
    );
  });

  it("finishes a recorded acceptance instead of starting another", async () => {
    const { repoPath, candidate } = await setup();
    const first = await accept(candidate);
    expect(first.recorded).toEqual([BRANCH]);
    const after = refs(repoPath);
    expect(await accept(candidate, first)).toEqual({ ...first, recorded: [] });
    expect(refs(repoPath)).toBe(after);

    // Recorded, but the person took the name before the branch was made.
    const later = await buildAcceptedCommit({ ...candidate, date: new Date("2026-02-03Z") });
    expect(later).not.toBe(first.commit);
    git(repoPath, ["branch", `rakazo/${SLUG}-2`, later]);
    const retried = await accept(candidate, { ref: `${BRANCH}-2`, commit: later });
    expect(retried).toEqual({ commit: later, ref: `${BRANCH}-3`, recorded: [`${BRANCH}-3`] });
    expect(git(repoPath, ["reflog", "show", "--format=%gs", `${BRANCH}-2`])).toMatch(/^branch:/);
  });

  it("makes the same commit whatever the repository's commit encoding", async () => {
    const { repoPath, candidate } = await setup();
    const plain = await buildAcceptedCommit(candidate);
    git(repoPath, ["config", "i18n.commitEncoding", "ISO-8859-1"]);
    expect(await buildAcceptedCommit(candidate)).toBe(plain);
    expect(git(repoPath, ["cat-file", "commit", plain])).not.toMatch(/^encoding /m);
  });

  it("leaves an occupied branch name alone, takes the next suffix and adopts it on retry", async () => {
    const { repoPath, head, candidate } = await setup();
    git(repoPath, ["update-ref", BRANCH, head]);
    git(repoPath, ["symbolic-ref", `${BRANCH}-2`, "refs/heads/main"]);

    const first = await accept(candidate);
    expect(first.ref).toBe(`${BRANCH}-3`);
    expect(git(repoPath, ["rev-parse", BRANCH])).toBe(head);
    expect(git(repoPath, ["rev-parse", "main"])).toBe(head);

    git(repoPath, ["update-ref", "-d", BRANCH]);
    expect(await accept(candidate, first)).toEqual({ ...first, recorded: [] });
  });

  it("takes no name that a branch or checkout could share on any file system", async () => {
    const { root, repoPath, head, candidate } = await setup();
    const sibling = path.join(root, "sibling");
    git(repoPath, ["branch", "rakazo/Add-A-Thing", head]);
    git(repoPath, ["pack-refs", "--all"]);
    git(repoPath, ["symbolic-ref", `${BRANCH}-2`, "refs/heads/unborn"]);
    git(repoPath, ["branch", `rakazo/${SLUG}-3/sub`, head]);
    git(repoPath, ["worktree", "add", "-q", "--detach", sibling, head]);
    git(sibling, ["switch", "-q", "--orphan", `rakazo/${SLUG}-4`]);
    const before = refs(repoPath);
    const reflog = git(repoPath, ["reflog", "show", "--format=%H %gs", "rakazo/Add-A-Thing"]);

    const { ref } = await accept(candidate);
    expect(ref).toBe(`${BRANCH}-5`);
    expect(git(repoPath, ["symbolic-ref", `${BRANCH}-2`])).toBe("refs/heads/unborn");
    expect(git(sibling, ["status", "--porcelain", "-b"])).toBe(
      `## No commits yet on rakazo/${SLUG}-4`,
    );
    expect(refs(repoPath)).toBe(
      [...before.split("\n"), `${ref} ${git(repoPath, ["rev-parse", ref])}`].sort().join("\n"),
    );
    expect(git(repoPath, ["reflog", "show", "--format=%H %gs", "rakazo/Add-A-Thing"])).toBe(reflog);
  });

  it("says what to rename when a branch named rakazo blocks the namespace", async () => {
    const { repoPath, head, candidate } = await setup();
    git(repoPath, ["update-ref", "refs/heads/rakazo", head]);
    await expect(accept(candidate)).rejects.toThrow(/branch named "rakazo"/);
    expect(git(repoPath, ["rev-parse", "rakazo"])).toBe(head);
  });

  it("refuses a diff that does not rebuild the reviewed files", async () => {
    const { repoPath, candidate } = await setup();
    const before = refs(repoPath);
    for (const tampered of [
      { ...candidate, treeDigest: "0".repeat(64) },
      { ...candidate, patchText: candidate.patchText.replace("\n+2\n", "\n+two\n") },
      { ...candidate, patchText: candidate.patchText.replace("\n one\n", "\n uno\n") },
    ]) {
      await expect(accept(tampered)).rejects.toThrow(/cannot be rebuilt exactly/);
    }
    await expect(accept({ ...candidate, patchText: "" })).rejects.toThrow(/no file differences/);
    expect(refs(repoPath)).toBe(before);
  });

  it("refuses a diff whose tree differs from the captured one where the digest cannot tell", async () => {
    const { worktree, head, candidate } = await setup((tree) =>
      writeFileSync(path.join(tree, "hello.txt"), "hello\n"),
    );
    const snap = () => captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit: head });
    chmodSync(path.join(worktree, "hello.txt"), 0o755);
    const executable = await snap();
    expect(executable.treeDigest).toBe(candidate.treeDigest);
    await expect(accept({ ...candidate, patchText: executable.patchText })).rejects.toThrow(
      /cannot be rebuilt exactly/,
    );
    await expect(accept({ ...candidate, treeId: null })).rejects.toThrow(/made again/);
  });

  it("tells a moved submodule pointer from a removed submodule", async () => {
    const { root, repoPath, candidate } = await setup();
    const sub = path.join(root, "sub");
    mkdirSync(sub);
    git(sub, ["init", "-q", "-b", "main"]);
    git(sub, ["commit", "-q", "--allow-empty", "-m", "sub initial"]);
    git(repoPath, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "dep"]);
    git(repoPath, ["commit", "-qm", "add submodule"]);
    const baseCommit = git(repoPath, ["rev-parse", "HEAD"]);
    const worktree = path.join(root, "task-with-submodule");
    git(repoPath, ["worktree", "add", "-q", "--detach", worktree, baseCommit]);
    git(worktree, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"]);
    const snap = () => captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit });

    git(path.join(worktree, "dep"), ["commit", "-q", "--allow-empty", "-m", "next"]);
    const moved = await snap();
    rmSync(path.join(worktree, "dep"), { recursive: true });
    const removed = await snap();
    expect(moved.treeDigest).toBe(removed.treeDigest);

    await expect(accept({ ...candidate, baseCommit, ...moved })).resolves.toBeDefined();
    await expect(
      accept({ ...candidate, baseCommit, ...removed, patchText: moved.patchText }),
    ).rejects.toThrow(/cannot be rebuilt exactly/);
  });

  it("refuses a binary file, which the saved diff does not carry", async () => {
    const { candidate } = await setup((worktree) => {
      writeFileSync(path.join(worktree, "image.bin"), Buffer.from([0, 1, 2, 0]));
    });
    await expect(accept(candidate)).rejects.toThrow(/cannot be rebuilt exactly/);
  });

  it("undoes only the branch it made, while it has not moved", async () => {
    const { repoPath, head, candidate } = await setup();
    git(repoPath, ["update-ref", "refs/heads/rakazo/theirs", head]);
    const before = refs(repoPath);
    const { commit, ref } = await accept(candidate);

    await deleteAcceptedBranch({ repoPath, ref, commit, candidateId: CANDIDATE_ID });
    expect(refs(repoPath)).toBe(before);
    // Already gone, so there is nothing left to do.
    await deleteAcceptedBranch({ repoPath, ref, commit, candidateId: CANDIDATE_ID });
    expect(refs(repoPath)).toBe(before);
  });

  it("reads an accepted branch as present, unproven, moved or gone", async () => {
    const { repoPath, head, candidate } = await setup();
    const { commit, ref } = await accept(candidate);
    const state = () => readAcceptedRefState({ repoPath, ref, commit, candidateId: CANDIDATE_ID });
    expect(await state()).toBe("present");
    git(repoPath, ["reflog", "expire", "--expire=all", ref]);
    expect(await state()).toBe("unproven");
    git(repoPath, ["update-ref", ref, head]);
    expect(await state()).toBe("moved");
    git(repoPath, ["update-ref", "-d", ref]);
    expect(await state()).toBe("gone");
  });

  it("adopts and deletes only a branch it can prove it made", async () => {
    const { repoPath, head, candidate } = await setup();
    const first = await accept(candidate);
    const undo = (target: { ref: string; commit: string }) =>
      deleteAcceptedBranch({ repoPath, ...target, candidateId: CANDIDATE_ID });
    await undo(first);

    // The person makes a branch of the same name at the same commit.
    git(repoPath, ["branch", `rakazo/${SLUG}`, first.commit]);
    const second = await accept(candidate);
    expect(second.ref).toBe(`${BRANCH}-2`);
    await expect(undo(first)).rejects.toThrow(`git branch -D rakazo/${SLUG}`);
    expect(git(repoPath, ["rev-parse", BRANCH])).toBe(first.commit);

    // Moved away and back, the branch carries the person's history.
    git(repoPath, ["update-ref", `${BRANCH}-2`, head]);
    git(repoPath, ["update-ref", `${BRANCH}-2`, second.commit]);
    await expect(undo(second)).rejects.toThrow("cannot prove");
    expect(git(repoPath, ["rev-parse", `${BRANCH}-2`])).toBe(second.commit);
  });

  it("refuses to delete a branch the person moved or has checked out", async () => {
    const { root, repoPath, head, candidate } = await setup();
    const { commit, ref } = await accept(candidate);
    const undo = () => deleteAcceptedBranch({ repoPath, ref, commit, candidateId: CANDIDATE_ID });

    const checkout = path.join(root, "checkout");
    git(repoPath, ["worktree", "add", "-q", checkout, `rakazo/${SLUG}`]);
    await expect(undo()).rejects.toThrow(`Branch "rakazo/${SLUG}" is checked out`);
    expect(git(repoPath, ["rev-parse", ref])).toBe(commit);

    git(checkout, ["commit", "-qm", "their follow-up", "--allow-empty"]);
    const theirs = git(checkout, ["rev-parse", "HEAD"]);
    git(repoPath, ["worktree", "remove", checkout]);
    await expect(undo()).rejects.toThrow(`Branch "rakazo/${SLUG}" has moved`);
    expect(git(repoPath, ["rev-parse", ref])).toBe(theirs);
    expect(git(repoPath, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("reviews and commits the history that is there, whatever replacement objects say", async () => {
    const { repoPath, worktree, head, candidate } = await setup((tree) =>
      writeFileSync(path.join(tree, "hello.txt"), "hello\n"),
    );
    writeFileSync(path.join(repoPath, "run.sh"), "echo a local change\n");
    git(repoPath, ["commit", "-qam", "edited history"]);
    git(repoPath, ["replace", head, "HEAD"]);
    writeFileSync(path.join(worktree, "run.sh"), "echo a local change\n");
    const snapshot = await captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit: head });

    const { commit } = await accept({ ...candidate, ...snapshot });
    const real = (...args: string[]) => git(repoPath, ["--no-replace-objects", ...args]);
    expect(real("rev-parse", `${commit}^`)).toBe(head);
    expect(real("diff", "--name-only", head, commit).split("\n")).toEqual(
      snapshot.changedFiles.map((file) => file.path).sort(),
    );
  });

  it("leaves no shared index file in the person's .git", async () => {
    const { repoPath, worktree, head, candidate } = await setup();
    git(repoPath, ["config", "core.splitIndex", "true"]);
    const sharedIndexes = () =>
      readdirSync(path.join(repoPath, ".git"), { recursive: true, encoding: "utf8" }).filter(
        (name) => path.basename(name).startsWith("sharedindex."),
      );
    const before = sharedIndexes();

    await captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit: head });
    await accept(candidate);
    expect(sharedIndexes()).toEqual(before);
  });

  it("refuses undo wherever Git keeps the branch, and while any rebase or bisect is in progress", async () => {
    const { root, repoPath, head, candidate } = await setup();
    const { commit, ref } = await accept(candidate);
    const undo = () => deleteAcceptedBranch({ repoPath, ref, commit, candidateId: CANDIDATE_ID });
    const name = `rakazo/${SLUG}`;
    const sibling = path.join(root, "sibling");
    const conflicts = (args: string[]) => expect(() => git(sibling, args)).toThrow();
    writeFileSync(path.join(repoPath, "src/a.txt"), "a competing edit\n");
    git(repoPath, ["commit", "-qam", "competing edit"]);
    const leaveSibling = () => git(repoPath, ["worktree", "remove", "--force", sibling]);
    const abortRebase = () => {
      git(sibling, ["rebase", "--abort"]);
      leaveSibling();
    };

    const inUse: Array<[string, () => void, () => void]> = [
      [
        "checked out here",
        () => git(repoPath, ["switch", "-q", name]),
        () => git(repoPath, ["switch", "-q", "main"]),
      ],
      [
        "checked out in a linked worktree",
        () => git(repoPath, ["worktree", "add", "-q", sibling, name]),
        leaveSibling,
      ],
      [
        "rebased",
        () => {
          git(repoPath, ["worktree", "add", "-q", sibling, name]);
          conflicts(["rebase", "-q", "main"]);
        },
        abortRebase,
      ],
      [
        "rebased with the apply backend",
        () => {
          git(repoPath, ["worktree", "add", "-q", sibling, name]);
          conflicts(["rebase", "-q", "--apply", "main"]);
        },
        abortRebase,
      ],
      [
        "updated by a rebase of a branch built on it",
        () => {
          git(repoPath, ["worktree", "add", "-q", "-b", "topic", sibling, name]);
          git(sibling, ["commit", "-q", "--allow-empty", "-m", "built on the accepted change"]);
          conflicts(["rebase", "-q", "--update-refs", "main"]);
          const plan = path.join(repoPath, ".git/worktrees/sibling/rebase-merge/update-refs");
          expect(readFileSync(plan, "utf8")).toContain(ref);
        },
        () => {
          abortRebase();
          git(repoPath, ["branch", "-D", "topic"]);
        },
      ],
      [
        "bisected",
        () => {
          git(repoPath, ["worktree", "add", "-q", sibling, name]);
          git(sibling, ["bisect", "start"]);
          git(sibling, ["switch", "-q", "--detach", head]);
        },
        () => {
          git(sibling, ["bisect", "reset"]);
          leaveSibling();
        },
      ],
    ];
    for (const [situation, start, finish] of inUse) {
      start();
      const refusal = await undo().then(
        () => "deleted",
        (error: Error) => error.message,
      );
      expect(refusal, situation).toContain(`git branch -D ${name}`);
      expect(git(repoPath, ["rev-parse", ref]), situation).toBe(commit);
      expect(() => git(repoPath, ["branch", "-D", name]), situation).toThrow(/used by worktree/);
      expect(git(repoPath, ["rev-parse", ref]), situation).toBe(commit);
      finish();
    }

    // Git would delete the branch during a rebase of another branch; undo still waits.
    git(repoPath, ["worktree", "add", "-q", "-b", "other", sibling, head]);
    writeFileSync(path.join(sibling, "src/a.txt"), "another edit\n");
    git(sibling, ["commit", "-qam", "another edit"]);
    conflicts(["rebase", "-q", "main"]);
    await expect(undo()).rejects.toThrow("a rebase or bisect is in progress");
    abortRebase();

    await undo();
    expect(() => git(repoPath, ["rev-parse", "--verify", "-q", ref])).toThrow();
  });

  it("runs no hook from the person's repository", async () => {
    const { root, repoPath, candidate } = await setup();
    const marker = path.join(root, "hook-ran");
    for (const name of ["reference-transaction", "post-index-change"]) {
      const hook = path.join(repoPath, ".git/hooks", name);
      writeFileSync(hook, `#!/bin/sh\necho ${name} >> '${marker}'\n`);
      chmodSync(hook, 0o755);
    }
    // Git 2.54 and later also run hooks declared in config; older Git ignores these keys.
    git(repoPath, ["config", "hook.Planted guard.v2.command", `echo config >> '${marker}' #`]);
    git(repoPath, ["config", "hook.Planted guard.v2.event", "reference-transaction"]);
    git(repoPath, ["config", "--add", "hook.Planted guard.v2.event", "post-index-change"]);
    // The hooks do fire for an ordinary Git command, so an absent marker below means something.
    git(repoPath, ["update-ref", "refs/heads/probe", "HEAD"]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const { commit, ref } = await accept(candidate);
    await deleteAcceptedBranch({ repoPath, ref, commit, candidateId: CANDIDATE_ID });
    expect(existsSync(marker)).toBe(false);

    const off = await configHooksOffEnv(repoPath);
    expect(git(repoPath, ["config", "--bool", "hook.Planted guard.v2.enabled"], off)).toBe("false");
  });
});
