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

/** How many characters at the end of text could begin a secret that the next chunk completes. */
function openSecretLength(text) {
  let open = 0;
  for (const secret of secretsSeen)
    for (let at = Math.max(0, text.length - secret.length + 1); at < text.length - open; at += 1)
      if (text[at] === secret[0] && secret.startsWith(text.slice(at))) {
        open = text.length - at;
        break;
      }
  return open;
}

/** Holds back only what could begin a secret, so a secret split across chunks is still caught. */
export function redactingWriter(write) {
  let held = "";
  return {
    push(chunk) {
      const clean = redact(held + chunk);
      const ready = clean.length - openSecretLength(clean);
      held = clean.slice(ready);
      if (ready > 0) write(clean.slice(0, ready));
    },
    end() {
      if (held) write(held);
      held = "";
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

export function manifestProblems(manifest, base) {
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

/** So every line the kit prints has them replaced, even when the manifest is refused. */
export function rememberSecrets(manifest) {
  for (const secret of Object.values(manifest?.secrets ?? {}))
    if (typeof secret === "string" && secret.length >= 16) secretsSeen.add(secret);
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
  const held = () => lstatOrNull(file)?.isFile() && readFileSync(file, "utf8") === mine;
  return {
    held,
    release() {
      if (held()) unlinkSync(file);
    },
  };
}
