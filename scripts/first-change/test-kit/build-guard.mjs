import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { dockerState, LABEL, POSTGRES_IMAGE, TOKEN_LABEL } from "./build-docker.mjs";
import {
  acquireLock,
  buildPaths,
  FOLDERS,
  KitError,
  lockReason,
  lstatOrNull,
  MANIFEST_FILE,
  MARKER_FILE,
  manifestProblems,
  markerText,
  rememberSecrets,
  STAGES,
  shellWord,
} from "./build-manifest.mjs";
import { git as runGit } from "./kit-git.mjs";

const short = (id) => String(id).slice(0, 12);
const reached = (manifest, stage) => STAGES.indexOf(manifest.stage) >= STAGES.indexOf(stage);
const PUT_BACK = "Put back the file the kit wrote; until then the kit changes nothing here.";

function regularFile({ base }) {
  const file = buildPaths(base).manifest;
  const stat = lstatOrNull(file);
  if (!stat)
    return [
      `${base} holds no ${MANIFEST_FILE}, so this kit did not make it. Give --dir a path that does not exist yet; the kit makes the directory.`,
    ];
  return stat.isFile() ? [] : [`${file} is not a regular file. ${PUT_BACK}`];
}

function ownerOnly({ base }) {
  const file = buildPaths(base).manifest;
  const stat = lstatSync(file);
  if (stat.uid !== process.getuid())
    return [
      `${file} belongs to user ${stat.uid}, not to you. Run the kit as the user who made the build.`,
    ];
  const mode = stat.mode & 0o777;
  return mode === 0o600
    ? []
    : [
        `${file} has mode ${mode.toString(8)}, and it holds the build's passwords. Make it readable by you alone, then run the kit again: chmod 600 ${shellWord(file)}`,
      ];
}

function schemaValid(build) {
  const file = buildPaths(build.base).manifest;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [`${file} is not valid JSON. ${PUT_BACK}`];
  }
  rememberSecrets(manifest);
  const problems = manifestProblems(manifest);
  if (problems.length)
    return [
      `${file} is not as this kit wrote it: ${problems.join("; ")}. Put back the file the kit wrote, or edit it back; until then the kit changes nothing here.`,
    ];
  build.manifest ??= manifest;
  return [];
}

function noLeftoverTemp({ base }) {
  const { manifest } = buildPaths(base);
  const temporary = `${manifest}.tmp`;
  return lstatOrNull(temporary)
    ? [
        `${temporary} is left from an interrupted write. Check that ${manifest} is complete, then delete the leftover: rm ${shellWord(temporary)}`,
      ]
    : [];
}

function takesTheLock(build) {
  if (build.lock)
    return build.lock.held()
      ? []
      : [`${buildPaths(build.base).lock} no longer holds this run's lock`];
  if (regularFile(build).length) return [];
  try {
    build.lock = acquireLock(build.base);
    return [];
  } catch (error) {
    if (error instanceof KitError) return [error.message];
    throw error;
  }
}

function notALink({ base }) {
  return FOLDERS.flatMap((folder) => {
    const dir = buildPaths(base)[folder];
    const stat = lstatOrNull(dir);
    if (!stat)
      return [`${dir} is missing. If you moved it, move it back; the build keeps its data there`];
    if (stat.isSymbolicLink())
      return [
        `${dir} is a symbolic link, so the kit did not make it. See it: ls -ld ${shellWord(dir)}`,
      ];
    return stat.isDirectory() ? [] : [`${dir} is not a folder. See it: ls -ld ${shellWord(dir)}`];
  });
}

function markerHasToken({ base, manifest }) {
  return FOLDERS.flatMap((folder) => {
    const dir = buildPaths(base)[folder];
    if (!lstatOrNull(dir)?.isDirectory()) return [];
    const marker = path.join(dir, MARKER_FILE);
    const ours =
      lstatOrNull(marker)?.isFile() &&
      readFileSync(marker, "utf8") === markerText(manifest, folder);
    return ours
      ? []
      : [
          `${dir} does not hold this build's marker for its ${folder} folder, so the kit did not make it there. If you moved or swapped the build's folders, put them back. See it: ls -A ${shellWord(dir)}`,
        ];
  });
}

function git(tools, args, dir = tools.clone) {
  const result = runGit(dir, args, { exec: tools.exec });
  if (result.error || result.status !== 0)
    throw new KitError(
      `git ${args.join(" ")} failed in ${dir}: ${(result.stderr || result.error?.message || "").trim()}`,
    );
  return result.stdout;
}

function worktreeRecords(tools) {
  const records = [];
  let record = null;
  for (const field of git(tools, ["worktree", "list", "--porcelain", "-z"]).split("\0")) {
    if (field === "") {
      if (record) records.push(record);
      record = null;
      continue;
    }
    const space = field.indexOf(" ");
    record ??= {};
    if (space < 0) record[field] = true;
    else record[field.slice(0, space)] = field.slice(space + 1);
  }
  if (record) records.push(record);
  return records;
}

export function checkoutState(manifest, base, tools) {
  const { checkout } = buildPaths(base);
  const record = worktreeRecords(tools).find((candidate) => candidate.worktree === checkout);
  const folder = lstatOrNull(checkout);
  const look = `See it: git -C ${shellWord(checkout)} status --ignored --short`;
  if (!record && !folder) return { state: "absent" };
  if (!folder) return { state: "missing" };
  if (!record)
    return {
      state: "other",
      why: `it is not a worktree of ${tools.clone}. See what it holds: ls -A ${shellWord(checkout)}`,
    };
  if (!folder.isDirectory())
    return { state: "other", why: `it is not a folder. See it: ls -ld ${shellWord(checkout)}` };
  if (record.locked !== lockReason(manifest))
    return {
      state: "other",
      why: `Git holds no lock on it with this build's token, so the kit did not make it. ${look}`,
    };
  const gitDir = runGit(checkout, ["rev-parse", "--absolute-git-dir"], { exec: tools.exec });
  const locked = gitDir.status === 0 ? path.join(gitDir.stdout.trim(), "locked") : null;
  if (
    !locked ||
    !lstatOrNull(locked)?.isFile() ||
    readFileSync(locked, "utf8").trim() !== lockReason(manifest)
  )
    return {
      state: "other",
      why: `the folder there is not the worktree the kit made: its Git directory holds no lock with this build's token. ${look}`,
    };
  if (record.HEAD !== manifest.commit || record.detached !== true)
    return {
      state: "other",
      why: `it is not at the build's commit ${manifest.commit.slice(0, 9)}, detached. ${look}`,
    };
  return { state: "ours" };
}

const checkoutOf = (build) =>
  (build.checkout ??= checkoutState(build.manifest, build.base, build.tools));

// No Git setting turns off every filter driver at once.
function noFilterDriver({ tools }) {
  const result = runGit(tools.clone, ["config", "--name-only", "--get-regexp", "^filter\\."], {
    exec: tools.exec,
  });
  const keys = result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
  return keys.length
    ? [
        `${tools.clone} configures a Git filter driver, which runs its own command while Git writes or compares the checkout: ${keys.join(", ")}. Remove it, or use a clone without one. See it: git -C ${shellWord(tools.clone)} config --get-regexp '^filter\\.'`,
      ]
    : [];
}

function lockedWithToken(build) {
  const { checkout } = buildPaths(build.base);
  const { state, why } = checkoutOf(build);
  if (state === "absent" && reached(build.manifest, "worktree"))
    return [
      `the build's checkout ${checkout} is gone, and Git no longer records it. Take this build down with --stop and start a new one in a new folder`,
    ];
  if (state === "missing")
    return [
      `the checkout ${checkout} is registered in ${build.tools.clone}, but its folder is missing. If you moved it, move it back`,
    ];
  if (state === "other") return [`the checkout ${checkout}: ${why}`];
  if (state === "ours" && !reached(build.manifest, "creating-worktree"))
    return [`${checkout} exists, and this build did not make it`];
  return [];
}

function onlyCommittedFiles(build) {
  if (checkoutOf(build).state !== "ours") return [];
  const { checkout } = buildPaths(build.base);
  const entries = (args) => git(build.tools, args, checkout).split("\0").filter(Boolean);
  const status = entries(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const untracked = status.filter((entry) => entry.startsWith("??")).map((entry) => entry.slice(3));
  const changed = status.filter((entry) => !entry.startsWith("??")).map((entry) => entry.slice(3));
  const hidden = entries(["ls-files", "-v", "-z"])
    .filter((entry) => !entry.startsWith("H "))
    .map((entry) => entry.slice(2));
  const at = shellWord(checkout);
  return [
    ...(changed.length
      ? [
          `the checkout ${checkout} has changes to tracked files, so it is not the build's commit: ${changed.join(", ")}. Put them back. See them: git -C ${at} status --short`,
        ]
      : []),
    ...(untracked.length
      ? [
          `the checkout ${checkout} has files Git does not track, and the build may read them: ${untracked.join(", ")}. Move them out of the checkout. See them: git -C ${at} status --short --untracked-files=all`,
        ]
      : []),
    ...(hidden.length
      ? [
          `the checkout ${checkout} marks tracked files assume-unchanged or skip-worktree, so Git does not look at them: ${hidden.join(", ")}. Clear the marks: git -C ${at} update-index --no-assume-unchanged --no-skip-worktree -- <file>`,
        ]
      : []),
  ];
}

const forbiddenEnvFile = (file, tracked) => {
  const name = path.basename(file);
  return name.startsWith(".env") && !(name.endsWith(".example") && tracked.has(file));
};

function noForbiddenEnvFile(build) {
  const { manifest, tools } = build;
  const { checkout } = buildPaths(build.base);
  const tracked = new Set(
    git(tools, ["ls-tree", "-r", "--name-only", "-z", manifest.commit])
      .split("\0")
      .filter((file) => !file.split("/").includes("node_modules")),
  );
  const { state } = checkoutOf(build);
  if (state === "absent")
    return [...tracked]
      .filter((file) => forbiddenEnvFile(file, tracked))
      .sort()
      .map(
        (file) =>
          `the build's commit ${manifest.commit.slice(0, 9)} tracks ${file}, a .env file, and only one whose name ends in .example may be in the checkout. It would change the build's settings: build a commit without it`,
      );
  if (state !== "ours") return [];
  const found = [];
  const walk = (dir, relative) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".git")
          walk(path.join(dir, entry.name), file);
      } else if (forbiddenEnvFile(file, tracked)) found.push(file);
    }
  };
  walk(checkout, "");
  return found
    .sort()
    .map(
      (file) =>
        `${path.join(checkout, file)} is a .env file, and only a tracked one whose name ends in .example may be in the checkout. It would change the build's settings: move it out of the checkout`,
    );
}

const dockerOf = (build) => (build.docker ??= dockerState(build.manifest, build.base, build.tools));

function dockerAnswers(build) {
  const { answered, reason } = dockerOf(build);
  return answered ? [] : [`Docker did not answer (${reason}). See why: docker info`];
}

function noStrangers(build) {
  const { answered, container, labelled = [] } = dockerOf(build);
  if (!answered) return [];
  return labelled
    .filter((id) => id !== container?.Id)
    .map(
      (id) =>
        `container ${short(id)} carries this build's label, and the manifest does not record it. See it: docker container inspect ${short(id)}`,
    );
}

function containerIdMatches(build) {
  const { container } = dockerOf(build);
  if (!container) return [];
  const id = build.manifest.containerId;
  const see = `See it: docker container inspect ${short(container.Id)}`;
  if (id)
    return container.Id === id
      ? []
      : [
          `Docker answers for the recorded container ${short(id)} with another one, ${short(container.Id)}. ${see}`,
        ];
  if (build.command === "start") return [];
  return [
    `container ${short(container.Id)} carries this build's label, and the manifest records none: an interrupted start made it. Run the build's start command again to adopt it, then --stop. ${see}`,
  ];
}

function containerHasBothLabels(build) {
  const { container } = dockerOf(build);
  if (!container) return [];
  const labels = container.Config?.Labels ?? {};
  const name = `container ${short(container.Id)}`;
  const see = `See it: docker container inspect ${short(container.Id)}`;
  return [
    ...(labels[LABEL] === build.base
      ? []
      : [`${name} does not carry the label ${LABEL}=${build.base}. ${see}`]),
    ...(labels[TOKEN_LABEL] === build.manifest.token
      ? []
      : [`${name} does not carry this build's token, so the kit did not make it. ${see}`]),
  ];
}

function containerShape(build) {
  const { container } = dockerOf(build);
  if (!container) return [];
  const { db } = build.manifest.ports;
  const name = `container ${short(container.Id)}`;
  const problems = [];
  if (container.Config?.Image !== POSTGRES_IMAGE)
    problems.push(`${name} runs ${container.Config?.Image}, not ${POSTGRES_IMAGE}`);
  const binding = JSON.stringify(container.HostConfig?.PortBindings?.["5432/tcp"] ?? null);
  if (binding !== JSON.stringify([{ HostIp: "127.0.0.1", HostPort: String(db) }]))
    problems.push(`${name} publishes ${binding}, not 127.0.0.1:${db}`);
  return problems.map((line) => `${line}. See it: docker container inspect ${short(container.Id)}`);
}

export const CHECKS = {
  manifest: [regularFile, ownerOnly, schemaValid, noLeftoverTemp],
  lock: [takesTheLock],
  folders: [notALink, markerHasToken],
  checkout: [noFilterDriver, lockedWithToken, onlyCommittedFiles, noForbiddenEnvFile],
  docker: [dockerAnswers, noStrangers, containerIdMatches, containerHasBothLabels, containerShape],
};

export const COMMANDS = {
  start: { needs: ["lock", "manifest", "folders", "checkout", "docker"] },
  stop: { needs: ["lock", "manifest", "docker"] },
  enable: { needs: ["manifest", "folders", "checkout", "docker"] },
};
const MADE_BY_A_FIRST_START = new Set(["lock", "manifest", "folders"]);
const REFUSAL_STOPS_THE_REST = new Set(["lock", "manifest"]);

export function guard(command, build) {
  build.command = command;
  build.docker = undefined;
  build.checkout = undefined;
  const lockBefore = build.lock;
  const problems = [];
  for (const need of COMMANDS[command].needs) {
    if (build.fresh && MADE_BY_A_FIRST_START.has(need)) continue;
    for (const check of CHECKS[need]) {
      problems.push(...check(build));
      if (problems.length && REFUSAL_STOPS_THE_REST.has(need)) break;
    }
    if (problems.length && REFUSAL_STOPS_THE_REST.has(need)) break;
  }
  const tookTheLockHere = build.lock !== lockBefore;
  if (problems.length && tookTheLockHere) {
    build.lock.release();
    build.lock = lockBefore;
  }
  return problems;
}
