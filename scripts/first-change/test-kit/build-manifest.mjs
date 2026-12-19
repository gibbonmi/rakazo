// The kit deletes nothing here but the lock file its own run wrote.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { workTreeHolding } from "./new-study.mjs";

export const KIT = "rakazo-first-change-test-kit";
export const MANIFEST_FILE = "first-change-build.json";
export const LOCK_FILE = "first-change-build.lock";
/** Holds the build's token, so a swapped folder is seen. */
export const MARKER_FILE = ".rakazo-first-change-kit";
export const FOLDERS = ["data", "workspaces", "repos"];
/** Neutral names, so nothing a participant sees says which build is older. */
export const NAMES = ["build-1", "build-2", "build-3"];
// A "creating-" stage is written before its thing is made. A stopped build never starts again.
export const STAGES = [
  "new",
  "creating-worktree",
  "worktree",
  "creating-container",
  "container",
  "stopped",
];
const MANIFEST_KEYS = [
  "checkImage",
  "commit",
  "container",
  "kit",
  "name",
  "ports",
  "ref",
  "secrets",
  "stage",
  "token",
];
export const PORT_NAMES = ["web", "api", "supervisor", "db"];
// A developer's own `pnpm dev` listens on these; a session must never take them over.
const RESERVED_PORTS = [3100, 5173, 7091];
export const APP_SECRETS = [
  "BETTER_AUTH_SECRET",
  "ENCRYPTION_KEY",
  "SANDBOX_SUPERVISOR_TOKEN",
  "SCREEN_PROXY_SECRET",
];
const SECRET_KEYS = ["postgresPassword", "appPassword", ...APP_SECRETS];
const HEX_64 = /^[0-9a-f]{64}$/;

const secretsSeen = new Set();

export function redact(text) {
  let clean = String(text);
  for (const secret of secretsSeen) clean = clean.replaceAll(secret, "<secret>");
  return clean;
}

/** A line at a time, so a secret split across two chunks of a child's output is still caught. */
export function redactingWriter(write) {
  const KEEP = 256;
  let pending = "";
  return {
    push(chunk) {
      pending += chunk;
      const cut = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r")) + 1;
      if (cut > 0) {
        write(redact(pending.slice(0, cut)));
        pending = pending.slice(cut);
      }
      if (pending.length > 64 * 1024) {
        write(redact(pending.slice(0, -KEEP)));
        pending = pending.slice(-KEEP);
      }
    },
    end() {
      if (pending) write(redact(pending));
      pending = "";
    },
  };
}

export class KitError extends Error {
  constructor(message) {
    super(redact(message));
  }
}

export function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function shellWord(word) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function buildPaths(base) {
  return {
    manifest: path.join(base, MANIFEST_FILE),
    lock: path.join(base, LOCK_FILE),
    checkout: path.join(base, "checkout"),
    data: path.join(base, "data"),
    workspaces: path.join(base, "workspaces"),
    repos: path.join(base, "repos"),
  };
}

export function containerName(base, name) {
  const digest = createHash("sha256").update(base).digest("hex").slice(0, 12);
  return `first-change-${name}-${digest}`;
}

export function lockReason(manifest) {
  return `${KIT} ${manifest.token}`;
}

export function shownPath(text) {
  return /\p{Cc}/u.test(text) ? JSON.stringify(text) : text;
}

export function buildDirProblems(base) {
  // A newline in a path would split a line of Git's or this kit's own output in two.
  if (/\p{Cc}/u.test(base))
    return [
      `${shownPath(base)} holds a control character, such as a newline or a tab. Give a path without one.`,
    ];
  const problems = [];
  const stat = lstatOrNull(base);
  const parent = path.dirname(base);
  if (stat?.isSymbolicLink())
    problems.push(
      `${base} is a symbolic link. Give the path of a directory that does not exist yet.`,
    );
  else if (stat && !stat.isDirectory()) problems.push(`${base} is not a directory.`);
  else if (!stat && !isDirectory(parent))
    return [`${parent} is not a directory. Make it first: the kit makes only ${base}.`];
  else {
    const real = stat ? realpathSync(base) : path.join(realpathSync(parent), path.basename(base));
    if (real !== base)
      problems.push(`${base} is reached through a symbolic link. Give its real path: ${real}`);
  }
  const workTree = workTreeHolding(base);
  if (workTree)
    problems.push(
      `${base} is inside the Git work tree ${workTree}. Pick a folder outside every repository.`,
    );
  for (let dir = parent; ; dir = path.dirname(dir)) {
    if (lstatOrNull(path.join(dir, MANIFEST_FILE)))
      problems.push(`${dir} holds a build of this kit. Pick a folder outside every build.`);
    if (path.dirname(dir) === dir) break;
  }
  return problems;
}

export function portsProblems(ports) {
  if (!ports || typeof ports !== "object") return ["it has no ports"];
  const problems = [];
  for (const name of PORT_NAMES) {
    const number = ports[name];
    if (!Number.isInteger(number) || number < 1024 || number > 65535)
      problems.push(`--${name}-port must be a port number from 1024 to 65535`);
    else if (RESERVED_PORTS.includes(number))
      problems.push(
        `--${name}-port ${number} is a default dev port. Pick one no other Rakazo server uses.`,
      );
  }
  if (Object.keys(ports).length !== PORT_NAMES.length)
    problems.push("it must hold exactly four ports");
  if (new Set(PORT_NAMES.map((name) => ports[name])).size !== PORT_NAMES.length)
    problems.push("the four ports must differ");
  return problems;
}

function manifestProblems(manifest, base) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    return ["it is not a JSON object"];
  const keys = Object.keys(manifest);
  const extra = keys.filter((key) => !MANIFEST_KEYS.includes(key));
  const missing = MANIFEST_KEYS.filter((key) => !keys.includes(key));
  const problems = [];
  if (extra.length) problems.push(`it holds fields this kit never writes: ${extra.join(", ")}`);
  if (missing.length) problems.push(`it lacks ${missing.join(", ")}`);
  if (missing.length) return problems;
  const { kit, name, ref, commit, ports, checkImage, container, stage, secrets, token } = manifest;
  if (kit !== KIT) problems.push(`it was not written by ${KIT}`);
  if (!NAMES.includes(name)) problems.push(`its name is not one of ${NAMES.join(", ")}`);
  if (typeof ref !== "string" || ref === "") problems.push("its ref is empty");
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) problems.push("its commit is not a commit id");
  if (portsProblems(ports).length) problems.push("its ports are not four distinct port numbers");
  if (typeof checkImage !== "string") problems.push("its check image is not text");
  if (!HEX_64.test(token)) problems.push("its token is not one the kit makes");
  const expectedName = NAMES.includes(name) ? containerName(base, name) : null;
  if (
    !container ||
    Object.keys(container).sort().join() !== "id,name" ||
    container.name !== expectedName ||
    !(container.id === null || HEX_64.test(container.id))
  )
    problems.push(`its container is not ${expectedName} with an id or none`);
  if (!STAGES.includes(stage)) problems.push(`its stage is not one of ${STAGES.join(", ")}`);
  else if (container && stage === "container" && container.id === null)
    problems.push("its stage is container, but it records no container id");
  else if (container && STAGES.indexOf(stage) < STAGES.indexOf("container") && container.id)
    problems.push(`its stage is ${stage}, but it records a container id`);
  if (
    !secrets ||
    Object.keys(secrets).sort().join() !== [...SECRET_KEYS].sort().join() ||
    !Object.values(secrets).every((value) => HEX_64.test(value))
  )
    problems.push("its secrets are not the ones the kit makes");
  return problems;
}

export function readManifest(base) {
  const file = buildPaths(base).manifest;
  const stat = lstatOrNull(file);
  if (!stat)
    throw new KitError(
      `${base} exists and holds no ${MANIFEST_FILE}, so this kit did not make it. Give --dir a path that does not exist yet; the kit makes the directory.`,
    );
  if (!stat.isFile())
    throw new KitError(
      `${file} is not a regular file. Put back the file the kit wrote; until then the kit changes nothing here.`,
    );
  if (stat.uid !== process.getuid())
    throw new KitError(
      `${file} belongs to user ${stat.uid}, not to you. Run the kit as the user who made the build.`,
    );
  const mode = stat.mode & 0o777;
  if (mode !== 0o600)
    throw new KitError(
      `${file} has mode ${mode.toString(8)}, and it holds the build's passwords. Make it readable by you alone, then run the kit again: chmod 600 ${shellWord(file)}`,
    );
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new KitError(
      `${file} is not valid JSON. Put back the file the kit wrote; until then the kit changes nothing here.`,
    );
  }
  for (const secret of Object.values(manifest?.secrets ?? {}))
    if (typeof secret === "string" && secret.length >= 16) secretsSeen.add(secret);
  const problems = manifestProblems(manifest, base);
  if (problems.length)
    throw new KitError(
      `${file} is not as this kit wrote it: ${problems.join("; ")}. Put back the file the kit wrote, or edit it back; until then the kit changes nothing here.`,
    );
  return manifest;
}

export function writeManifest(base, manifest) {
  const file = buildPaths(base).manifest;
  const temporary = `${file}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new KitError(
      `${temporary} is left from an interrupted write. Check that ${file} is complete, then delete the leftover: rm ${shellWord(temporary)}`,
    );
  }
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

export function newManifest(base, { name, ref, commit, ports, checkImage }) {
  const secrets = Object.fromEntries(
    SECRET_KEYS.map((key) => [key, randomBytes(32).toString("hex")]),
  );
  for (const secret of Object.values(secrets)) secretsSeen.add(secret);
  return {
    kit: KIT,
    name,
    ref,
    commit,
    ports,
    checkImage,
    token: randomBytes(32).toString("hex"),
    container: { name: containerName(base, name), id: null },
    stage: "new",
    secrets,
  };
}

export function manifestMismatches(manifest, wanted) {
  return [
    ["name", manifest.name, wanted.name],
    ["commit", manifest.commit, wanted.commit],
    ["check image", manifest.checkImage, wanted.checkImage],
    ...PORT_NAMES.map((port) => [`${port} port`, manifest.ports[port], wanted.ports[port]]),
  ]
    .filter(([, built, asked]) => built !== asked)
    .map(
      ([field, built, asked]) =>
        `${field}: the build has ${built || "none"}, this run asks for ${asked || "none"}`,
    );
}

export function makeFolders(base, manifest) {
  for (const folder of FOLDERS) {
    const dir = buildPaths(base)[folder];
    mkdirSync(dir);
    writeFileSync(path.join(dir, MARKER_FILE), `${manifest.token}\n`, { flag: "wx", mode: 0o600 });
  }
}

export function folderProblems(base, manifest) {
  const problems = [];
  for (const folder of FOLDERS) {
    const dir = buildPaths(base)[folder];
    const stat = lstatOrNull(dir);
    const marker = path.join(dir, MARKER_FILE);
    const markerStat = stat?.isDirectory() ? lstatOrNull(marker) : null;
    if (!stat)
      problems.push(
        `${dir} is missing. If you moved it, move it back; the build keeps its data there`,
      );
    else if (!stat.isDirectory())
      problems.push(`${dir} is not a folder. See it: ls -ld ${shellWord(dir)}`);
    else if (!markerStat?.isFile() || readFileSync(marker, "utf8").trim() !== manifest.token)
      problems.push(
        `${dir} does not hold this build's marker, so the kit did not make it. If you moved the build's folder, move it back. See it: ls -A ${shellWord(dir)}`,
      );
  }
  return problems;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** The kit never clears another run's lock. */
export function acquireLock(base) {
  const file = buildPaths(base).lock;
  const mine = `${process.pid} ${randomBytes(8).toString("hex")}\n`;
  try {
    writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const stat = lstatOrNull(file);
    const pid = stat?.isFile() ? Number.parseInt(readFileSync(file, "utf8"), 10) : Number.NaN;
    if (Number.isInteger(pid) && pid > 0 && processAlive(pid))
      throw new KitError(
        `Another run of the kit, process ${pid}, holds ${file}. One run works on a build at a time: wait for it, or stop it first.`,
      );
    throw new KitError(
      `${file} was left by ${Number.isInteger(pid) ? `process ${pid}, which has ended` : "a run that ended"}. Check that no run of the kit works on this build (ps -p ${Number.isInteger(pid) ? pid : "<id>"}), then clear the lock: rm ${shellWord(file)}`,
    );
  }
  return {
    release() {
      const stat = lstatOrNull(file);
      if (stat?.isFile() && readFileSync(file, "utf8") === mine) unlinkSync(file);
    },
  };
}
