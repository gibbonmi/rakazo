// What a command is about to touch decides which checks it must pass; no command checks on its own.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  DATA_PATH,
  dockerState,
  LABEL,
  POSTGRES_IMAGE,
  TOKEN_LABEL,
  volumeName,
} from "./build-docker.mjs";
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
  rememberSecrets,
  STAGES,
  shellWord,
} from "./build-manifest.mjs";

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
  const problems = manifestProblems(manifest, build.base);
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

function notHeldByAnotherRun(build) {
  if (build.lock)
    return build.lock.held()
      ? []
      : [`${buildPaths(build.base).lock} no longer holds this run's lock`];
  // A folder the kit did not make gets no lock file; the manifest's checks name it.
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
      lstatOrNull(marker)?.isFile() && readFileSync(marker, "utf8").trim() === manifest.token;
    return ours
      ? []
      : [
          `${dir} does not hold this build's marker, so the kit did not make it. If you moved the build's folder, move it back. See it: ls -A ${shellWord(dir)}`,
        ];
  });
}

function git(tools, args) {
  const result = tools.exec("git", ["-C", tools.clone, ...args]);
  if (result.error || result.status !== 0)
    throw new KitError(
      `git ${args.join(" ")} failed in ${tools.clone}: ${(result.stderr || result.error?.message || "").trim()}`,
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

/** `ours` only when Git's record and the worktree's own Git directory both hold the token. */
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
  const gitDir = tools.exec("git", ["-C", checkout, "rev-parse", "--absolute-git-dir"]);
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

function lockedWithToken(build) {
  const { checkout } = buildPaths(build.base);
  const { state, why } = checkoutOf(build);
  if (state === "missing")
    return [
      `the checkout ${checkout} is registered in ${build.tools.clone}, but its folder is missing. If you moved it, move it back`,
    ];
  if (state === "other") return [`the checkout ${checkout}: ${why}`];
  if (state === "ours" && !reached(build.manifest, "creating-worktree"))
    return [`${checkout} exists, and this build did not make it`];
  return [];
}

function noTrackedEdit(build) {
  if (checkoutOf(build).state !== "ours") return [];
  const { checkout } = buildPaths(build.base);
  const result = build.tools.exec("git", [
    "-C",
    checkout,
    "-c",
    "core.fsmonitor=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=no",
  ]);
  if (result.status !== 0)
    return [`git status failed in ${checkout}: ${(result.stderr ?? "").trim()}`];
  const changed = result.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
  return changed.length
    ? [
        `the checkout ${checkout} has changes to tracked files, so it is not the build's commit: ${changed.join(", ")}. Put them back. See them: git -C ${shellWord(checkout)} status --short`,
      ]
    : [];
}

const forbiddenEnvFile = (file, tracked) => {
  const name = path.basename(file);
  return name.startsWith(".env") && !(name.endsWith(".example") && tracked.has(file));
};

/** Before the checkout exists, the commit's own files are what it will hold. */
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
  const { answered, labelledContainers = [], labelledVolumes = [] } = dockerOf(build);
  if (!answered) return [];
  const { name } = build.manifest.container;
  return [
    ...labelledContainers
      .map((line) => line.split(" "))
      .filter(([, found]) => found !== name)
      .map(
        ([id, found]) =>
          `container ${short(id)}, named ${found}, carries this build's label but not its name. See it: docker container inspect ${short(id)}`,
      ),
    ...labelledVolumes
      .filter((found) => found !== volumeName(build.manifest))
      .map(
        (found) =>
          `volume ${found} carries this build's label but not its name. See it: docker volume inspect ${found}`,
      ),
  ];
}

/** A start adopts a container the manifest does not record when its labels say the kit made it. */
function containerIdMatches(build) {
  const { container } = dockerOf(build);
  if (!container) return [];
  const { name, id } = build.manifest.container;
  const see = `See it: docker container inspect ${short(container.Id)}`;
  if (id)
    return container.Id === id
      ? []
      : [
          `Docker's container ${name} is ${short(container.Id)}, but the manifest records ${short(id)}. ${see}`,
        ];
  if (build.command === "start") return [];
  return [
    `Docker has a container ${name}, ${short(container.Id)}, and the manifest records none: an interrupted start may have made it. Run the build's start command again to adopt it, then --stop. ${see}`,
  ];
}

function containerHasBothLabels(build) {
  const { container } = dockerOf(build);
  if (!container) return [];
  const { name } = build.manifest.container;
  const labels = container.Config?.Labels ?? {};
  const see = `See it: docker container inspect ${short(container.Id)}`;
  return [
    ...(labels[LABEL] === build.base
      ? []
      : [`container ${name} does not carry the label ${LABEL}=${build.base}. ${see}`]),
    ...(labels[TOKEN_LABEL] === build.manifest.token
      ? []
      : [
          `container ${name} does not carry this build's token, so the kit did not make it. ${see}`,
        ]),
  ];
}

function containerShape(build) {
  const { container } = dockerOf(build);
  if (!container) return [];
  const { manifest } = build;
  const { name } = manifest.container;
  const problems = [];
  if (container.Name !== `/${name}`)
    problems.push(`container ${short(container.Id)} is named ${container.Name}, not ${name}`);
  if (container.Config?.Image !== POSTGRES_IMAGE)
    problems.push(`container ${name} runs ${container.Config?.Image}, not ${POSTGRES_IMAGE}`);
  const binding = JSON.stringify(container.HostConfig?.PortBindings?.["5432/tcp"] ?? null);
  const expected = JSON.stringify([{ HostIp: "127.0.0.1", HostPort: String(manifest.ports.db) }]);
  if (binding !== expected)
    problems.push(`container ${name} publishes ${binding}, not 127.0.0.1:${manifest.ports.db}`);
  const mounts = (container.Mounts ?? []).map(
    (mount) => `${mount.Type} ${mount.Name ?? mount.Source} at ${mount.Destination}`,
  );
  const want = `volume ${volumeName(manifest)} at ${DATA_PATH}`;
  if (mounts.join() !== want)
    problems.push(`container ${name} mounts ${mounts.join(", ") || "nothing"}, not only ${want}`);
  return problems.map((line) => `${line}. See it: docker container inspect ${short(container.Id)}`);
}

function volumeHasBothLabels(build) {
  const { volume } = dockerOf(build);
  if (!volume) return [];
  const labels = volume.Labels ?? {};
  return labels[LABEL] === build.base && labels[TOKEN_LABEL] === build.manifest.token
    ? []
    : [
        `volume ${volume.Name} does not carry this build's labels, so the kit did not make it. See it: docker volume inspect ${volume.Name}`,
      ];
}

export const CHECKS = {
  manifest: [regularFile, ownerOnly, schemaValid, noLeftoverTemp],
  lock: [notHeldByAnotherRun],
  folders: [notALink, markerHasToken],
  checkout: [lockedWithToken, noTrackedEdit, noForbiddenEnvFile],
  docker: [
    dockerAnswers,
    noStrangers,
    containerIdMatches,
    containerHasBothLabels,
    containerShape,
    volumeHasBothLabels,
  ],
};

// The lock comes first, so nothing is read while another run writes. Enable runs beside the app.
export const COMMANDS = {
  start: { needs: ["lock", "manifest", "folders", "checkout", "docker"] },
  stop: { needs: ["lock", "manifest", "docker"] },
  enable: { needs: ["manifest", "folders", "checkout", "docker"] },
};
// A first start makes these, so its later guard checks them once they exist.
const MADE_BY_A_FIRST_START = new Set(["lock", "manifest", "folders"]);
// Every later check reads the manifest, and none runs while another run holds the build.
const FIRST_REFUSAL_ENDS = new Set(["lock", "manifest"]);

/** Every problem the command's needs find; a refusal releases a lock this call took. */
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
      if (problems.length && FIRST_REFUSAL_ENDS.has(need)) break;
    }
    if (problems.length && FIRST_REFUSAL_ENDS.has(need)) break;
  }
  if (problems.length && build.lock !== lockBefore) {
    build.lock.release();
    build.lock = lockBefore;
  }
  return problems;
}
