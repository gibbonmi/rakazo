import { spawnSync } from "node:child_process";

// No hook, file monitor, replacement ref, or system or global setting of the repository runs.
const SWITCHED_OFF = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

export const gitArgs = (dir, args) => ["-C", dir, ...SWITCHED_OFF, ...args];

function gitEnvironment(extra) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    ...extra,
  };
}

const spawnGit = (file, args, options) =>
  spawnSync(file, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  });

export function git(dir, args, { exec = spawnGit, env, ...options } = {}) {
  return exec("git", gitArgs(dir, args), { ...options, env: gitEnvironment(env) });
}

export function gitOutput(dir, args, options) {
  const result = git(dir, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")} failed in ${dir}: ${String(result.stderr).trim()}`);
  return result.stdout;
}
