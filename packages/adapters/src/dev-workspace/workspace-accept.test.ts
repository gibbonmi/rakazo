import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acceptedBranchName,
  buildAcceptedCommit,
  deleteAcceptedBranch,
  isAcceptedCommitIntact,
  placeAcceptedBranch,
  readAcceptedBranch,
  readBranches,
} from "./workspace-accept-git.js";
import {
  captureWorkspaceSnapshot,
  ensureTaskWorktree,
  matchesRecordedTree,
} from "./workspace-git.js";
import { commitFixture, withLostOutput } from "./workspace-git.test-support.js";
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

const CANDIDATE_ID = "candidate-1";
const BRANCH = acceptedBranchName("add-a-thing", CANDIDATE_ID);
const NAME = BRANCH.slice("refs/heads/".length);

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

async function accept(
  candidate: Parameters<typeof buildAcceptedCommit>[0],
  commit?: string,
  onPrepared: () => Promise<void> = async () => {},
) {
  const built = commit ?? (await buildAcceptedCommit(candidate));
  await placeAcceptedBranch(
    {
      repoPath: candidate.repoPath,
      branches: await readBranches(candidate.repoPath),
      ref: BRANCH,
      commit: built,
      candidateId: CANDIDATE_ID,
      botName: candidate.botName,
    },
    onPrepared,
  );
  return { commit: built, ref: BRANCH };
}

const undoRef = (
  repoPath: string,
  ref: string,
  commit: string,
  accepted = true,
  onPrepared: () => Promise<void> = async () => {},
) => deleteAcceptedBranch({ repoPath, ref, commit, accepted }, onPrepared);

const stateOf = async (repoPath: string, commit: string, accepted = true) =>
  readAcceptedBranch({
    branches: await readBranches(repoPath),
    ref: BRANCH,
    commit,
    accepted,
  });

const refs = (repoPath: string) =>
  git(repoPath, ["for-each-ref", "--format=%(refname) %(objectname)"]);

describe("accepting a task change into the person's repository", () => {
  it("creates one commit on the base with exactly the candidate's tree and touches nothing else", async () => {
    const { root, repoPath, worktree, head, candidate } = await setup();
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

  it("names each change once, from its title and a token of its id", () => {
    expect(BRANCH).toMatch(/^refs\/heads\/rakazo\/add-a-thing-[0-9a-f]{8}$/);
    expect(acceptedBranchName("add-a-thing", "candidate-2")).not.toBe(BRANCH);
    expect(acceptedBranchName("ends-with-", CANDIDATE_ID)).toMatch(/\/ends-with-[0-9a-f]{8}$/);
    expect(acceptedBranchName("", CANDIDATE_ID)).toMatch(/\/task-[0-9a-f]{8}$/);
  });

  it("reads its name from the tip and the recorded commit alone", async () => {
    const { repoPath, head, candidate } = await setup();
    const commit = await buildAcceptedCommit(candidate);
    const read = async () => [
      await stateOf(repoPath, commit, false),
      await stateOf(repoPath, commit),
    ];
    expect(await read()).toEqual(["gone", "gone"]);
    git(repoPath, ["update-ref", BRANCH, commit]);
    expect(await read()).toEqual(["present", "present"]);
    const followUp = git(repoPath, [
      "commit-tree",
      `${commit}^{tree}`,
      "-p",
      commit,
      "-m",
      "theirs",
    ]);
    git(repoPath, ["update-ref", BRANCH, followUp]);
    expect(await read()).toEqual(["unrelated", "moved"]);
    git(repoPath, ["update-ref", BRANCH, head]);
    expect(await read()).toEqual(["unrelated", "moved"]);
    git(repoPath, ["update-ref", "-d", BRANCH]);
    git(repoPath, ["symbolic-ref", BRANCH, "refs/heads/main"]);
    expect(await read()).toEqual(["unrelated", "moved"]);
  });

  it("puts the change at its name only where the name is free or holds the change", async () => {
    const { repoPath, head, candidate } = await setup();
    const commit = await buildAcceptedCommit(candidate);
    git(repoPath, ["branch", NAME, head]);
    const before = refs(repoPath);
    await expect(accept(candidate, commit)).rejects.toThrow(
      `Branch "${NAME}" is in the way, so nothing was accepted. Rename it, then accept again.`,
    );
    expect(refs(repoPath)).toBe(before);

    git(repoPath, ["branch", "-m", NAME, "kept"]);
    await accept(candidate, commit);
    expect(await stateOf(repoPath, commit)).toBe("present");
    const placed = refs(repoPath);
    await accept(candidate, commit);
    expect(refs(repoPath)).toBe(placed);
    const followUp = git(repoPath, [
      "commit-tree",
      `${commit}^{tree}`,
      "-p",
      commit,
      "-m",
      "theirs",
    ]);
    git(repoPath, ["update-ref", BRANCH, followUp]);
    await expect(accept(candidate, commit)).rejects.toThrow(
      `Branch "${NAME}" is in the way, so nothing was accepted. Rename it, then accept again.`,
    );
    expect(git(repoPath, ["rev-parse", BRANCH])).toBe(followUp);
  });

  it("makes the same commit whatever the repository's commit encoding", async () => {
    const { repoPath, candidate } = await setup();
    const plain = await buildAcceptedCommit(candidate);
    git(repoPath, ["config", "i18n.commitEncoding", "ISO-8859-1"]);
    expect(await buildAcceptedCommit(candidate)).toBe(plain);
    expect(git(repoPath, ["cat-file", "commit", plain])).not.toMatch(/^encoding /m);
  });

  it("refuses, naming it, anything that could share its name's file on some file system", async () => {
    const { root, repoPath, head, candidate } = await setup();
    const commit = await buildAcceptedCommit(candidate);
    const sibling = path.join(root, "sibling");
    git(repoPath, ["worktree", "add", "-q", "--detach", sibling, head]);
    const caseVariant = NAME.replace("add-a-thing", "Add-A-Thing");
    const inTheWay: Array<[string, () => void, () => void]> = [
      [
        caseVariant,
        () => {
          git(repoPath, ["branch", caseVariant, head]);
          git(repoPath, ["pack-refs", "--all"]);
        },
        () => git(repoPath, ["branch", "-D", caseVariant]),
      ],
      [
        `${NAME}/sub`,
        () => git(repoPath, ["branch", `${NAME}/sub`, head]),
        () => git(repoPath, ["branch", "-D", `${NAME}/sub`]),
      ],
      [
        NAME,
        () => git(sibling, ["switch", "-q", "--orphan", NAME]),
        () => git(sibling, ["switch", "-q", "--detach", head]),
      ],
      [
        NAME,
        () => git(repoPath, ["symbolic-ref", BRANCH, "refs/heads/unborn"]),
        () => git(repoPath, ["symbolic-ref", "--delete", BRANCH]),
      ],
    ];
    for (const [blocking, start, finish] of inTheWay) {
      start();
      const before = refs(repoPath);
      await expect(accept(candidate, commit), blocking).rejects.toThrow(
        `Branch "${blocking}" is in the way`,
      );
      expect(refs(repoPath), blocking).toBe(before);
      finish();
    }
    await accept(candidate, commit);
    expect(await stateOf(repoPath, commit)).toBe("present");
  });

  it("names the blocking branch or folder as spelled when it stops rakazo/ branches", async () => {
    const { repoPath, head, candidate } = await setup();
    git(repoPath, ["update-ref", "refs/heads/RAKAZO", head]);
    await expect(accept(candidate)).rejects.toThrow(
      `Branch "RAKAZO" is in the way of this change's branch "${NAME}"`,
    );
    git(repoPath, ["update-ref", "-d", "refs/heads/RAKAZO"]);

    git(repoPath, ["update-ref", "refs/heads/Rakazo/keep", head]);
    await expect(accept(candidate)).rejects.toThrow(
      `Branch "Rakazo/keep" is in the way of this change's branch "${NAME}"`,
    );
    git(repoPath, ["update-ref", "-d", "refs/heads/Rakazo/keep"]);
    rmSync(path.join(repoPath, ".git", "refs", "heads", "Rakazo"), {
      recursive: true,
      force: true,
    });

    mkdirSync(path.join(repoPath, ".git", "refs", "heads", "Rakazo"), { recursive: true });
    await expect(accept(candidate)).rejects.toThrow(
      `A branch folder named "Rakazo" is in the way of this change's branch "${NAME}"`,
    );
    expect(git(repoPath, ["for-each-ref", "refs/heads/rakazo"])).toBe("");
  });

  it("aborts the prepared Git transaction cleanly when the save fails", async () => {
    const { repoPath, candidate } = await setup();
    const before = refs(repoPath);
    await expect(
      accept(candidate, undefined, async () => {
        throw new Error("save failed");
      }),
    ).rejects.toThrow("save failed");
    expect(refs(repoPath)).toBe(before);
    expect(existsSync(path.join(repoPath, ".git", `${BRANCH}.lock`))).toBe(false);

    const { commit, ref } = await accept(candidate);
    await expect(
      undoRef(repoPath, ref, commit, true, async () => {
        throw new Error("undo save failed");
      }),
    ).rejects.toThrow("undo save failed");
    expect(git(repoPath, ["rev-parse", ref])).toBe(commit);
    expect(existsSync(path.join(repoPath, ".git", `${BRANCH}.lock`))).toBe(false);
  });

  it("names a temporary lock rather than a moved or occupied branch", async () => {
    const { spawn } = await import("node:child_process");
    const { repoPath, candidate } = await setup();
    const commit = await buildAcceptedCommit(candidate);
    const holdLock = (command: string) => {
      const child = spawn("git", ["update-ref", "--no-deref", "--stdin"], {
        cwd: repoPath,
        env: safeGitEnv(),
      });
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        out += d;
      });
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout.on("data", () => {
          if (out.includes("prepare: ok")) resolve();
        });
        child.once("close", () => {
          if (!out.includes("prepare: ok")) reject(new Error("holder failed to prepare"));
        });
      });
      child.stdin.write(`start\n${command}\nprepare\n`);
      return {
        ready,
        release: async () => {
          child.stdin.write("abort\n");
          child.stdin.end();
          await new Promise((resolve) => child.once("close", resolve));
        },
      };
    };

    const absentHolder = holdLock(`verify ${BRANCH} ${"0".repeat(40)}`);
    await absentHolder.ready;
    try {
      await expect(accept(candidate, commit)).rejects.toThrow(
        `Git could not create branch "${NAME}", so nothing was accepted.`,
      );
    } finally {
      await absentHolder.release();
    }

    await accept(candidate, commit);
    const presentHolder = holdLock(`verify ${BRANCH} ${commit}`);
    await presentHolder.ready;
    try {
      await expect(undoRef(repoPath, BRANCH, commit)).rejects.toThrow(
        `Git could not delete branch "${NAME}", so it was left in place. Undo again.`,
      );
    } finally {
      await presentHolder.release();
    }
    expect(await undoRef(repoPath, BRANCH, commit)).toBe("deleted");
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
    expect(matchesRecordedTree(moved, removed)).toBe(false);
    expect(matchesRecordedTree(moved, { ...removed, treeId: null })).toBe(true);

    await expect(accept({ ...candidate, baseCommit, ...moved })).resolves.toBeDefined();
    await expect(
      accept({ ...candidate, baseCommit, ...removed, patchText: moved.patchText }),
    ).rejects.toThrow(/cannot be rebuilt exactly/);
  });

  it("refuses a binary file or text that is not UTF-8, which the saved diff does not carry", async () => {
    const binary = await setup((worktree) => {
      writeFileSync(path.join(worktree, "image.bin"), Buffer.from([0, 1, 2, 0]));
    });
    await expect(accept(binary.candidate)).rejects.toThrow(/cannot be rebuilt exactly/);

    const { repoPath, worktree, candidate } = await setup(() => undefined);
    writeFileSync(path.join(repoPath, "src/a.txt"), Buffer.from("// caf\xe9\ntwo\n", "latin1"));
    git(repoPath, ["commit", "-qam", "Latin-1 text"]);
    const base = git(repoPath, ["rev-parse", "HEAD"]);
    git(worktree, ["checkout", "-q", "--detach", base]);
    writeFileSync(path.join(worktree, "src/a.txt"), "// caf\u00e9\nTWO\n", "utf8");
    const latin1 = await captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit: base });
    await expect(accept({ ...candidate, ...latin1, baseCommit: base })).rejects.toThrow(
      /cannot be rebuilt exactly/,
    );
  });

  it("undoes only the branch it made, while it has not moved", async () => {
    const { repoPath, head, candidate } = await setup();
    git(repoPath, ["update-ref", "refs/heads/rakazo/theirs", head]);
    const before = refs(repoPath);
    const { commit, ref } = await accept(candidate);
    expect(() => git(repoPath, ["branch", "-d", NAME])).toThrow(/not fully merged/);

    expect(await undoRef(repoPath, ref, commit)).toBe("deleted");
    expect(refs(repoPath)).toBe(before);
    expect(await undoRef(repoPath, ref, commit)).toBe("already_gone");
    expect(refs(repoPath)).toBe(before);
  });

  it("undoes a branch at its recorded commit after Git maintenance dropped its log", async () => {
    const { repoPath, candidate } = await setup();
    const commit = await buildAcceptedCommit(candidate);
    const message = `rakazo: accepted candidate ${CANDIDATE_ID}`;
    const created = [
      "update-ref",
      "--create-reflog",
      "-m",
      message,
      BRANCH,
      commit,
      "0".repeat(40),
    ];
    const hundredDaysAgo = new Date(Date.now() - 100 * 86_400_000).toISOString();
    git(repoPath, created, { GIT_COMMITTER_DATE: hundredDaysAgo });
    git(repoPath, ["gc", "-q"]);
    expect(git(repoPath, ["reflog", "show", "--format=%gs", BRANCH])).toBe("");

    expect(await undoRef(repoPath, BRANCH, commit)).toBe("deleted");
    expect(refs(repoPath)).not.toContain(BRANCH);
  });

  it("leaves a branch that moves between undo's look and its delete", async () => {
    const { root, repoPath, head, candidate } = await setup();
    const { commit } = await accept(candidate);
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" update-ref --no-deref --stdin"*) '${real}' -C '${repoPath}' update-ref ${BRANCH} ${head} ;; esac\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    const outer = process.env.PATH;
    process.env.PATH = `${bin}:${outer}`;
    try {
      await expect(undoRef(repoPath, BRANCH, commit)).rejects.toThrow("has moved");
    } finally {
      process.env.PATH = outer;
    }
    expect(git(repoPath, ["rev-parse", BRANCH])).toBe(head);
  });

  it("refuses to delete a branch the person moved or has checked out", async () => {
    const { root, repoPath, head, candidate } = await setup();
    const { commit, ref } = await accept(candidate);
    const undo = () => undoRef(repoPath, ref, commit);

    const checkout = path.join(root, "checkout");
    git(repoPath, ["worktree", "add", "-q", checkout, NAME]);
    await expect(undo()).rejects.toThrow(`Branch "${NAME}" is checked out`);
    expect(git(repoPath, ["rev-parse", ref])).toBe(commit);

    git(checkout, ["commit", "-qm", "their follow-up", "--allow-empty"]);
    const theirs = git(checkout, ["rev-parse", "HEAD"]);
    git(repoPath, ["worktree", "remove", checkout]);
    await expect(undo()).rejects.toThrow(`Branch "${NAME}" has moved`);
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

  it("reviews every file it commits under its own name, whatever the repository's diff settings", async () => {
    const { root, repoPath, candidate } = await setup();
    mkdirSync(path.join(repoPath, "plan b"));
    writeFileSync(path.join(repoPath, "plan b/draft.md"), "the draft\n");
    writeFileSync(path.join(repoPath, "plan b/list.md"), "one\n\nthree\n");
    const { head: baseCommit } = commitFixture(repoPath, ["plan b"]);
    const worktree = path.join(root, "task-with-unusual-names");
    git(repoPath, ["worktree", "add", "-q", "--detach", worktree, baseCommit]);

    renameSync(path.join(worktree, "plan b/draft.md"), path.join(worktree, "final.md"));
    renameSync(path.join(worktree, "src/old.txt"), path.join(worktree, 'plan b/"café".txt'));
    writeFileSync(path.join(worktree, "plan b/list.md"), "one\n\n3\n");
    writeFileSync(path.join(worktree, "plan b/notes.md"), "new\n");
    writeFileSync(path.join(worktree, "src/a.txt"), "one\rdiff --git a/no.md b/no.md\n");
    writeFileSync(path.join(worktree, "src/copy.txt"), "one\ntwo\nthree\n");
    writeFileSync(path.join(worktree, "tab\tback\\slash\x01.md"), "new\n");
    const plainSnapshot = await captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit });
    git(repoPath, ["config", "color.ui", "always"]);
    // Git before 2.45 ignores these two.
    git(repoPath, ["config", "diff.srcPrefix", "old/"]);
    git(repoPath, ["config", "diff.dstPrefix", "new/"]);
    git(repoPath, ["config", "diff.renames", "copies"]);
    git(repoPath, ["config", "diff.suppressBlankEmpty", "true"]);
    const snapshot = await captureWorkspaceSnapshot({ worktreePath: worktree, baseCommit });
    const { commit } = await accept({ ...candidate, ...snapshot, baseCommit });

    expect(snapshot).toEqual(plainSnapshot);
    const { changedFiles, patchText } = snapshot;
    expect(changedFiles.map((file) => [file.status, file.oldPath, file.path])).toEqual([
      ["renamed", "plan b/draft.md", "final.md"],
      ["renamed", "src/old.txt", 'plan b/"café".txt'],
      ["modified", undefined, "plan b/list.md"],
      ["added", undefined, "plan b/notes.md"],
      ["modified", undefined, "src/a.txt"],
      ["added", undefined, "src/copy.txt"],
      ["added", undefined, "tab\tback\\slash\x01.md"],
    ]);
    const committed = git(repoPath, ["diff", "--name-only", "-z", baseCommit, commit]);
    expect(committed.split("\0")).toEqual([...changedFiles.map((file) => file.path), ""]);
    expect(changedFiles.map((file) => file.patch).join("")).toBe(patchText);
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

  it("refuses undo wherever Git keeps the branch, and while any rebase, am or bisect is in progress", async () => {
    const { root, repoPath, head, candidate } = await setup();
    const { commit, ref } = await accept(candidate);
    const undo = () => undoRef(repoPath, ref, commit);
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
        () => git(repoPath, ["switch", "-q", NAME]),
        () => git(repoPath, ["switch", "-q", "main"]),
      ],
      [
        "checked out in a linked worktree",
        () => git(repoPath, ["worktree", "add", "-q", sibling, NAME]),
        leaveSibling,
      ],
      [
        "rebased",
        () => {
          git(repoPath, ["worktree", "add", "-q", sibling, NAME]);
          conflicts(["rebase", "-q", "main"]);
        },
        abortRebase,
      ],
      [
        "rebased with the apply backend",
        () => {
          git(repoPath, ["worktree", "add", "-q", sibling, NAME]);
          conflicts(["rebase", "-q", "--apply", "main"]);
        },
        abortRebase,
      ],
      [
        "updated by a rebase of a branch built on it",
        () => {
          git(repoPath, ["worktree", "add", "-q", "-b", "topic", sibling, NAME]);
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
          git(repoPath, ["worktree", "add", "-q", sibling, NAME]);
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
      const expected = situation.startsWith("checked out")
        ? "Switch that working tree to another branch"
        : 'A rebase, "git am" or bisect is in progress';
      expect(refusal, situation).toContain(expected);
      expect(refusal, situation).not.toContain("git branch -D");
      expect(git(repoPath, ["rev-parse", ref]), situation).toBe(commit);
      expect(() => git(repoPath, ["branch", "-D", NAME]), situation).toThrow();
      expect(git(repoPath, ["rev-parse", ref]), situation).toBe(commit);
      finish();
    }

    git(repoPath, ["worktree", "add", "-q", "-b", "other", sibling, head]);
    writeFileSync(path.join(sibling, "src/a.txt"), "another edit\n");
    git(sibling, ["commit", "-qam", "another edit"]);
    conflicts(["rebase", "-q", "main"]);
    await expect(undo()).rejects.toThrow('A rebase, "git am" or bisect is in progress');
    abortRebase();

    git(repoPath, ["worktree", "add", "-q", sibling, head]);
    writeFileSync(path.join(sibling, "src/a.txt"), "conflict\n");
    git(sibling, ["commit", "-qam", "conflict"]);
    const patch = git(repoPath, ["format-patch", "-1", "--stdout", "main"]);
    expect(() => {
      execFileSync("git", ["am"], {
        cwd: sibling,
        env: {
          ...safeGitEnv(),
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        input: patch,
        stdio: "pipe",
      });
    }).toThrow();
    expect(existsSync(path.join(repoPath, ".git/worktrees/sibling/rebase-apply"))).toBe(true);
    await expect(undo()).rejects.toThrow('A rebase, "git am" or bisect is in progress');
    git(sibling, ["am", "--abort"]);
    leaveSibling();

    const upperName = NAME.toUpperCase();
    git(repoPath, ["worktree", "add", "-q", "-b", upperName, sibling, head]);
    await expect(undo()).resolves.toBe("deleted");
    leaveSibling();
    git(repoPath, ["branch", "-D", upperName]);
    expect(() => git(repoPath, ["rev-parse", "--verify", "-q", ref])).toThrow();
  });

  it("on a case-insensitive repo, undo ignores an unrelated Rakazo/ checkout while still guarding the target branch and creation", async () => {
    const { root, repoPath, head, candidate } = await setup();
    git(repoPath, ["config", "core.ignorecase", "true"]);
    const { commit, ref } = await accept(candidate);
    const sibling = path.join(root, "sibling");
    git(repoPath, ["worktree", "add", "-q", "--detach", sibling, head]);

    git(sibling, ["switch", "-q", "--orphan", "Rakazo/other"]);
    await expect(undoRef(repoPath, ref, commit)).resolves.toBe("deleted");
    expect(() => git(repoPath, ["rev-parse", "--verify", "-q", ref])).toThrow();
    expect(git(sibling, ["symbolic-ref", "HEAD"])).toBe("refs/heads/Rakazo/other");

    await expect(accept(candidate, commit)).rejects.toThrow(
      `Branch "Rakazo/other" is in the way of this change's branch "${NAME}"`,
    );
    expect(() => git(repoPath, ["rev-parse", "--verify", "-q", ref])).toThrow();

    git(sibling, ["switch", "-q", "--detach", head]);
    await accept(candidate, commit);
    git(sibling, ["switch", "-q", NAME]);
    await expect(undoRef(repoPath, ref, commit), NAME).rejects.toThrow(
      `Branch "${NAME}" is checked out, so branch "${NAME}" was left in place.`,
    );
    expect(git(repoPath, ["rev-parse", ref]), NAME).toBe(commit);

    for (const targetVariant of [
      NAME.replace("rakazo/", "Rakazo/"),
      NAME.replace("add-a-thing", "Add-A-Thing"),
    ]) {
      git(sibling, ["switch", "-q", "--orphan", targetVariant]);
      await expect(undoRef(repoPath, ref, commit), targetVariant).rejects.toThrow(
        `Branch "${targetVariant}" is checked out, so branch "${NAME}" was left in place.`,
      );
      expect(git(repoPath, ["rev-parse", ref]), targetVariant).toBe(commit);
    }

    git(sibling, ["switch", "-q", "--detach", head]);
    await expect(undoRef(repoPath, ref, commit)).resolves.toBe("deleted");
  });

  it.each<[string, (repoPath: string) => void]>([
    ["worktree", (repoPath) => git(repoPath, ["switch", "-q", NAME])],
    [
      "core.ignorecase",
      (repoPath) => {
        git(repoPath, ["config", "core.ignorecase", "true"]);
        git(repoPath, ["switch", "-q", "--orphan", NAME.replace("rakazo/", "Rakazo/")]);
      },
    ],
    ["--git-common-dir", (repoPath) => git(repoPath, ["bisect", "start"])],
  ])("keeps a branch that is in use when undo loses Git's %s output", async (argument, occupy) => {
    const { repoPath, candidate } = await setup();
    const { commit, ref } = await accept(candidate);
    occupy(repoPath);

    const undo = withLostOutput(argument, () => undoRef(repoPath, ref, commit));
    await expect(undo).rejects.toThrow(/timed out/);
    expect(git(repoPath, ["rev-parse", ref])).toBe(commit);
  });

  it("does not report an accepted branch as gone when Git's list of branches is lost", async () => {
    const { repoPath, candidate } = await setup();
    const { commit } = await accept(candidate);

    expect(await stateOf(repoPath, commit)).toBe("present");
    await expect(withLostOutput("for-each-ref", () => stateOf(repoPath, commit))).rejects.toThrow(
      /timed out/,
    );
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
    git(repoPath, ["update-ref", "refs/heads/probe", "HEAD"]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const { commit, ref } = await accept(candidate);
    await undoRef(repoPath, ref, commit);
    expect(existsSync(marker)).toBe(false);
  });

  it("fetches no missing commit, which a partial clone does through a program its config names", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "rakazo-accept-"));
    tempDirs.push(root);
    const origin = path.join(root, "origin");
    mkdirSync(origin);
    writeFileSync(path.join(origin, "a.txt"), "one\n");
    commitFixture(origin, ["a.txt"]);
    git(origin, ["config", "uploadpack.allowFilter", "true"]);
    const repoPath = path.join(root, "repo");
    git(root, ["clone", "-q", "--filter=blob:none", `file://${origin}`, repoPath]);
    const marker = path.join(root, "fetched");
    const program = path.join(root, "their-upload-pack");
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexec git-upload-pack "$@"\n`, {
      mode: 0o755,
    });
    git(repoPath, ["config", "remote.origin.uploadpack", program]);
    git(repoPath, ["config", "protocol.file.allow", "always"]);
    const missing = "0123456789abcdef0123456789abcdef01234567";
    expect(() => git(repoPath, ["cat-file", "-e", missing])).toThrow();
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    git(repoPath, ["branch", NAME]);
    const intact = { repoPath, commit: missing, treeId: null, baseCommit: missing };
    expect(await isAcceptedCommitIntact(intact)).toBe(false);
    expect(await stateOf(repoPath, missing, false)).toBe("unrelated");
    expect(existsSync(marker)).toBe(false);
  });
});
