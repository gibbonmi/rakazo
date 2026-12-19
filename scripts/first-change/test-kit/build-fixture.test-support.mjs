import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST_FILE } from "./build-manifest.mjs";
import { docker } from "./docker-stand-in.mjs";
import { startBuild } from "./start-build.mjs";

export const kitDir = path.dirname(fileURLToPath(import.meta.url));
export const ISOLATED_GIT = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const IDENTITY = {
  GIT_AUTHOR_NAME: "Kit",
  GIT_AUTHOR_EMAIL: "kit@example.com",
  GIT_AUTHOR_DATE: "2026-01-05T09:00:00Z",
  GIT_COMMITTER_NAME: "Kit",
  GIT_COMMITTER_EMAIL: "kit@example.com",
  GIT_COMMITTER_DATE: "2026-01-05T09:00:00Z",
};

export function git(cwd, ...args) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...ISOLATED_GIT, ...IDENTITY },
  });
}

export function gitOk(cwd, ...args) {
  const result = git(cwd, ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function makeClone(clone, files = {}) {
  mkdirSync(clone, { recursive: true });
  const all = {
    ".gitignore": "node_modules/\n.env.local\n*.log\n",
    ".env.example": "DATABASE_URL=\n",
    "apps/web/main.js": "export {};\n",
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(clone, file)), { recursive: true });
    writeFileSync(path.join(clone, file), text);
  }
  gitOk(clone, "init", "--quiet", "--initial-branch=main");
  gitOk(clone, "add", "--all");
  gitOk(clone, "commit", "--quiet", "-m", "Start");
  return gitOk(clone, "rev-parse", "HEAD");
}

export function standInTools(clone, state, output) {
  const exec = (file, args, options = {}) => {
    state.executed.push([file, ...args]);
    if (file === "docker") return docker(state, args, options.env ?? {});
    if (file === "pnpm") {
      state.pnpm.push(args.join(" "));
      return { status: 0, stdout: "", stderr: "" };
    }
    return spawnSync(file, args, {
      cwd: options.cwd,
      encoding: "utf8",
      env: { ...(options.env ?? process.env), ...ISOLATED_GIT },
    });
  };
  return {
    clone,
    exec,
    run: async (file, args, options) => exec(file, args, options),
    portFree: async () => true,
    wait: async () => {},
    write: (text) => output.push(text),
  };
}

export async function withStudy(body, files) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "first-change-build-")));
  try {
    const clone = path.join(dir, "clone");
    const commit = makeClone(clone, files);
    const study = path.join(dir, "study");
    mkdirSync(study);
    const state = { containers: [], volumes: [], calls: [], pnpm: [], executed: [] };
    const output = [];
    const tools = standInTools(clone, state, output);
    const request = (fields = {}) => ({
      name: "build-1",
      ref: commit,
      dir: path.join(study, "build-1"),
      ports: { web: 5320, api: 3250, supervisor: 3251, db: 3252 },
      checkImage: "",
      run: true,
      ...fields,
    });
    const start = async (fields, withTools = tools) => {
      const started = await startBuild(request(fields), withTools);
      started?.lock.release();
      return started;
    };
    await body({ dir, clone, commit, study, state, output, tools, request, start });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const base = (study) => path.join(study, "build-1");
export const manifestPath = (study) => path.join(base(study), MANIFEST_FILE);
export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
export const writeJson = (file, value) => {
  writeFileSync(file, JSON.stringify(value));
  chmodSync(file, 0o600);
};
export const editManifest = (study, edit) => {
  const manifest = readJson(manifestPath(study));
  edit(manifest);
  writeJson(manifestPath(study), manifest);
};
export const registered = (clone, dir) =>
  gitOk(clone, "worktree", "list", "--porcelain").split("\n").includes(`worktree ${dir}`);
export const printed = (output) => output.join("");
export const tree = (dir) =>
  readdirSync(dir, { recursive: true })
    .sort()
    .map((entry) => {
      const stat = lstatSync(path.join(dir, entry));
      return `${entry} ${stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "link" : "file"}`;
    });
export const deletingCommands = (state) =>
  state.executed.filter(
    ([file, ...args]) =>
      ["rm", "rmdir", "unlink", "mv"].includes(file) ||
      (file === "git" &&
        args.includes("worktree") &&
        !args.includes("add") &&
        !args.includes("list")),
  );

/** Everything a command could change: the study's files, Docker's state, Git's worktrees and pnpm's calls. */
export function snapshot({ study, clone, state }) {
  const files = readdirSync(study, { recursive: true })
    .sort()
    .map((entry) => {
      const file = path.join(study, entry);
      const stat = lstatSync(file);
      const mode = (stat.mode & 0o777).toString(8);
      if (stat.isSymbolicLink()) return `${entry} -> ${readlinkSync(file)}`;
      if (stat.isDirectory()) return `${entry}/ ${mode}`;
      return `${entry} ${mode} ${readFileSync(file, "utf8")}`;
    });
  return JSON.stringify(
    {
      files,
      containers: state.containers,
      volumes: state.volumes,
      worktrees: gitOk(clone, "worktree", "list", "--porcelain"),
      pnpm: state.pnpm,
    },
    null,
    1,
  );
}
