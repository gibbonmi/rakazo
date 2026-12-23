import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import path from "node:path";
import { prepareWorkspaceFileEdit } from "./workspace-git.js";
import { safeGitEnv } from "./workspace-security.js";

export function commitFixture(repoPath: string, files: string[]) {
  const env = safeGitEnv({
    GIT_AUTHOR_NAME: "Test Dev",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Dev",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoPath, env, encoding: "utf8" }).trim();
  if (!existsSync(path.join(repoPath, ".git"))) git("init", "-b", "main");
  git("add", "--", ...files);
  git("commit", "-qm", "fixture");
  return { repoPath, head: git("rev-parse", "HEAD") };
}

export async function applyWorkspaceFileEdit(
  input: Parameters<typeof prepareWorkspaceFileEdit>[0],
) {
  const changeFile = await prepareWorkspaceFileEdit(input);
  return changeFile();
}

/**
 * Lets every Git call with this argument that `body` starts finish, then drops all but the first
 * character of its output. Node's own timeout does the same to a finished Git when the process
 * stalls past it.
 */
export async function withLostOutput<T>(argument: string, body: () => Promise<T>): Promise<T> {
  const loseOutput = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };
    // Node announces a child just before it spawns it.
    process.nextTick(() => {
      if (!child.spawnargs.includes(argument)) return;
      child.stdout!.pause();
      child.once("exit", () => {
        child.stdout!.read(1);
        child.stdout!.destroy();
      });
    });
  };
  subscribe("child_process", loseOutput);
  try {
    return await body();
  } finally {
    unsubscribe("child_process", loseOutput);
  }
}
