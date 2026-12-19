#!/usr/bin/env node
// The kit deletes nothing on disk.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  dockerCommands,
  dockerState,
  removeDatabase,
  startFacts,
  stopProblems,
  volumeName,
} from "./build-docker.mjs";
import {
  APP_SECRETS,
  acquireLock,
  buildDirProblems,
  buildPaths,
  FOLDERS,
  folderProblems,
  KitError,
  lockReason,
  lstatOrNull,
  makeFolders,
  manifestMismatches,
  NAMES,
  newManifest,
  PORT_NAMES,
  portsProblems,
  readManifest,
  redact,
  redactingWriter,
  STAGES,
  shellWord,
  shownPath,
  writeManifest,
} from "./build-manifest.mjs";

const SERVICES = ["@rakazo/api", "@rakazo/worker", "@rakazo/web", "@rakazo/sandbox-supervisor"];
const PARENT_SETTINGS =
  /^(PATH|HOME|TMPDIR|TZ|LANG|LANGUAGE|LC_[A-Z]+|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy)$/;
const CLONE = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."));

const USAGE = `Usage:
  start-build.mjs <build-1|build-2|build-3> <commit> --dir <new-directory>
    --web-port <port> --api-port <port> [--supervisor-port <port>] [--db-port <port>]
    [--check-image <image> | --no-check-image] [--run]
  start-build.mjs --dir <build-directory> --enable-projects
  start-build.mjs --dir <build-directory> --stop`;

function refusal(base, problems) {
  return new KitError(
    `Refusing to touch the build in ${shownPath(base)}:\n${problems.map((line) => `  - ${line}`).join("\n")}`,
  );
}

export function buildEnvironment(manifest, base, parent = process.env) {
  const { web, api, supervisor, db } = manifest.ports;
  const { secrets } = manifest;
  const paths = buildPaths(base);
  const database = (user, password) => `postgres://${user}:${password}@127.0.0.1:${db}/rakazo`;
  const appDatabase = database("rakazo_app", secrets.appPassword);
  return {
    ...Object.fromEntries(Object.entries(parent).filter(([name]) => PARENT_SETTINGS.test(name))),
    NODE_ENV: "development",
    // The app would otherwise read a .env from the checkout or any folder above it.
    RAKAZO_ENV_FILE: "none",
    RAKAZO_DEV_HOST: "127.0.0.1",
    RAKAZO_WEB_BIND: "127.0.0.1",
    WEB_PORT: String(web),
    WEB_ORIGIN: `http://127.0.0.1:${web}`,
    BETTER_AUTH_URL: `http://127.0.0.1:${web}`,
    API_HOST: "127.0.0.1",
    API_PORT: String(api),
    API_URL: `http://127.0.0.1:${api}`,
    API_PROXY_TARGET: `http://127.0.0.1:${api}`,
    SUPERVISOR_HOST: "127.0.0.1",
    SUPERVISOR_PORT: String(supervisor),
    SANDBOX_SUPERVISOR_URL: `http://127.0.0.1:${supervisor}`,
    DATABASE_MIGRATION_URL: database("rakazo", secrets.postgresPassword),
    DATABASE_URL: appDatabase,
    REALTIME_DATABASE_URL: appDatabase,
    DATA_DIR: paths.data,
    RAKAZO_WORKSPACE_ROOTS: paths.repos,
    RAKAZO_WORKSPACE_STATE_DIR: paths.workspaces,
    RAKAZO_WORKSPACE_CHECK_IMAGE: manifest.checkImage,
    SIGNUPS_ENABLED: "true",
    ...Object.fromEntries(APP_SECRETS.map((name) => [name, secrets[name]])),
  };
}

function git(tools, args) {
  const result = tools.exec("git", ["-C", tools.clone, ...args]);
  if (result.error || result.status !== 0)
    throw new KitError(
      `git ${args.join(" ")} failed in ${tools.clone}: ${(result.stderr || result.error?.message || "").trim()}`,
    );
  return result.stdout;
}

function resolveCommit(tools, ref) {
  const result = tools.exec("git", [
    "-C",
    tools.clone,
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (result.status !== 0)
    throw new KitError(
      `${ref} is not a commit in ${tools.clone}. Fetch it, then pass its commit id: git rev-parse --verify 'origin/<branch>^{commit}'`,
    );
  return result.stdout.trim();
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

function checkoutState(manifest, base, tools) {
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

export function envFileProblems(manifest, base, tools) {
  const { checkout } = buildPaths(base);
  const tracked = new Set(
    git(tools, ["ls-tree", "-r", "--name-only", "-z", manifest.commit]).split("\0"),
  );
  const found = [];
  const walk = (dir, relative) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".git")
          walk(path.join(dir, entry.name), file);
      } else if (
        entry.name.startsWith(".env") &&
        !(entry.name.endsWith(".example") && tracked.has(file))
      )
        found.push(file);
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

function changedFiles(base, tools) {
  const { checkout } = buildPaths(base);
  const result = tools.exec("git", [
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

function buildFacts(manifest, base, tools, fresh) {
  const paths = buildPaths(base);
  const reached = (stage) => STAGES.indexOf(manifest.stage) >= STAGES.indexOf(stage);
  const problems = [];
  const facts = { problems, adoptCheckout: false };
  if (manifest.stage === "stopped") {
    problems.push(
      "this build was stopped with --stop, and its database is gone. Start a new build in a new folder",
    );
    return facts;
  }
  if (!fresh) problems.push(...folderProblems(base, manifest));

  const checkout = checkoutState(manifest, base, tools);
  const where = `the checkout ${paths.checkout}`;
  if (checkout.state === "missing")
    problems.push(
      `${where} is registered in ${tools.clone}, but its folder is missing. If you moved it, move it back`,
    );
  else if (checkout.state === "other") problems.push(`${where}: ${checkout.why}`);
  else if (!reached("creating-worktree") && checkout.state === "ours")
    problems.push(`${paths.checkout} exists, and this build did not make it`);
  else if (manifest.stage === "creating-worktree" && checkout.state === "ours")
    facts.adoptCheckout = true;
  else if (reached("worktree") && checkout.state === "absent")
    problems.push(
      `the build's checkout ${paths.checkout} is gone. Take this build down with --stop and start a new one in a new folder`,
    );
  if (checkout.state === "ours")
    problems.push(...envFileProblems(manifest, base, tools), ...changedFiles(base, tools));

  const { problems: dockerProblems, ...docker } = startFacts(manifest, base, tools);
  problems.push(...dockerProblems);
  return { ...facts, ...docker };
}

function buildSteps(manifest, base, tools, facts) {
  const paths = buildPaths(base);
  const env = buildEnvironment(manifest, base);
  const { name } = manifest.container;
  const docker = dockerCommands(manifest, base);
  const reached = (stage) => STAGES.indexOf(manifest.stage) >= STAGES.indexOf(stage);
  const record = (stage) => {
    manifest.stage = stage;
    writeManifest(base, manifest);
  };
  const capture = ([file, ...args], options = {}) => {
    const result = tools.exec(file, args, options);
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(
        `${[file, ...args].join(" ")} exited with ${result.status}: ${(result.stderr ?? "").trim()}`,
      );
    return result.stdout ?? "";
  };
  const show = async ([file, ...args], options = {}) => {
    const result = await tools.run(file, args, options);
    if (result.status !== 0)
      throw new Error(`${[file, ...args].join(" ")} exited with ${result.status ?? result.signal}`);
  };
  // Locked in the step that makes it, so no prune can forget the token.
  const worktreeAdd = [
    "git",
    "-C",
    tools.clone,
    "worktree",
    "add",
    "--detach",
    "--lock",
    "--reason",
    lockReason(manifest),
    paths.checkout,
    manifest.commit,
  ];
  return [
    {
      title: `Check out ${manifest.commit.slice(0, 9)} on its own, in ${paths.checkout}`,
      command: worktreeAdd,
      done: () => reached("worktree"),
      run: () => {
        if (facts.adoptCheckout) {
          record("worktree");
          tools.write("Adopted the checkout that an interrupted run made.\n");
          return;
        }
        record("creating-worktree");
        capture(worktreeAdd);
        record("worktree");
      },
    },
    {
      title: "Install its dependencies",
      command: ["pnpm", "install", "--frozen-lockfile"],
      run: () => show(["pnpm", "install", "--frozen-lockfile"], { cwd: paths.checkout, env }),
    },
    {
      title: "Generate its database client",
      command: ["pnpm", "--filter", "@rakazo/db", "generate"],
      run: () => show(["pnpm", "--filter", "@rakazo/db", "generate"], { cwd: paths.checkout, env }),
    },
    {
      title: `Start a Postgres that only this build uses, on 127.0.0.1:${manifest.ports.db}, with its data in the volume ${volumeName(manifest)}`,
      command: [...docker.volume, "\n", ...docker.run],
      done: () => reached("container"),
      run: () => {
        if (facts.adoptContainer) {
          manifest.container.id = facts.adoptContainer;
          record("container");
          tools.write(`Adopted container ${name}, which an interrupted run made.\n`);
          return;
        }
        record("creating-container");
        if (!facts.volumeMade) capture(docker.volume);
        const output = capture(docker.run, {
          env: { ...process.env, POSTGRES_PASSWORD: manifest.secrets.postgresPassword },
        });
        manifest.container.id = output.trim();
        record("container");
      },
    },
    {
      title: "Wait until it accepts connections",
      run: async () => {
        const { id } = manifest.container;
        const state = dockerState(manifest, base, tools);
        if (!state.answered || state.container?.Id !== id)
          throw new Error(
            `Docker does not show container ${name} as ${id.slice(0, 12)}: ${state.reason ?? "no such container"}`,
          );
        if (state.container.State?.Running !== true) capture(["docker", "start", id]);
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const ready = tools.exec("docker", [
            "exec",
            id,
            "pg_isready",
            "-q",
            "-U",
            "rakazo",
            "-d",
            "rakazo",
          ]);
          if (ready.status === 0) return;
          await tools.wait(1000);
        }
        throw new Error(`${name} did not accept connections within 60 seconds`);
      },
    },
    ...(manifest.checkImage
      ? [
          {
            title: "Load the image repository checks run in",
            command: ["docker", "pull", manifest.checkImage],
            run: () => show(["docker", "pull", manifest.checkImage]),
          },
        ]
      : []),
    {
      title: "Create the tables and the app's database login",
      command: ["pnpm", "db:migrate"],
      run: () => show(["pnpm", "db:migrate"], { cwd: paths.checkout, env }),
    },
  ];
}

function serveStep(manifest, base) {
  return {
    title: `Start the app at http://127.0.0.1:${manifest.ports.web} (Ctrl-C stops it)`,
    command: [
      "pnpm",
      "exec",
      "turbo",
      "dev",
      "--env-mode=loose",
      ...SERVICES.map((service) => `--filter=${service}`),
    ],
    cwd: buildPaths(base).checkout,
    env: buildEnvironment(manifest, base),
  };
}

const shown = (command) =>
  command
    .map((word) => (word === "\n" ? "\n" : shellWord(word)))
    .join(" ")
    .replaceAll(" \n ", "\n");

function operatorSteps(manifest, base, clone) {
  const copy = path.join(buildPaths(base).repos, "report-helpers");
  const kit = (file) => shellWord(path.join(clone, "scripts/first-change/test-kit", file));
  return `Before each participant:
  1. Open http://127.0.0.1:${manifest.ports.web} in this build's own browser profile. Sign up with a
     placeholder account, such as p1-${manifest.name}@example.com for P1.
  2. In onboarding, connect the session's model.
  3. Open Settings, then Labs, and turn on Projects. Skip this if the build has no such switch.
  4. Enable Projects for the account's Space:
       node ${kit("start-build.mjs")} --dir ${shellWord(base)} --enable-projects
  5. Make the participant's practice copy, with the variant the plan gives (A, B or C):
       node ${kit("make-practice-repo.mjs")} <variant> ${shellWord(copy)}
  6. Reload the page and close every other tab.

When the person says "done", and at the cap:
  node ${kit("verify-accepted.mjs")} ${shellWord(copy)}
After the condition, move the copy out of the build, for example:
  mv ${shellWord(copy)} "$SESSIONS/done/P<n>-${manifest.name}"

When the study is over, stop the app with Ctrl-C, then stop the build's database. That removes its
container and volume, and nothing on disk:
  node ${kit("start-build.mjs")} --dir ${shellWord(base)} --stop
`;
}

async function busyPorts(ports, facts, tools) {
  for (const portName of PORT_NAMES) {
    if (portName === "db" && facts.running) continue;
    if (!(await tools.portFree(ports[portName])))
      return [`Port ${ports[portName]} (--${portName}-port) is in use. Pick another.`];
  }
  return [];
}

export async function startBuild(request, tools = defaultTools()) {
  const { name, ref, ports, checkImage } = request;
  if (!NAMES.includes(name))
    throw new KitError(`The name must be one of ${NAMES.join(", ")}.\n${USAGE}`);
  const badPorts = portsProblems(ports);
  if (badPorts.length) throw new KitError(badPorts.join("\n"));
  const base = path.resolve(request.dir);
  const dirProblems = buildDirProblems(base);
  if (dirProblems.length) throw refusal(base, dirProblems);
  const commit = resolveCommit(tools, ref);
  const exists = lstatOrNull(base) !== null;
  const wanted = { name, commit, ports, checkImage };
  const ownManifest = () => {
    const found = readManifest(base);
    const mismatches = manifestMismatches(found, wanted);
    if (mismatches.length) throw refusal(base, mismatches);
    return found;
  };
  let manifest = exists
    ? ownManifest()
    : newManifest(base, { name, ref, commit, ports, checkImage });
  const header = `# Rakazo "${name}" build: ${ref} at ${commit}
# Record the name and this commit id in the sheet's build column.
# Build directory: ${base}
`;
  const serve = serveStep(manifest, base);

  if (!request.run) {
    tools.write(header);
    for (const [index, step] of [...buildSteps(manifest, base, tools, {}), serve].entries())
      tools.write(
        `\n# ${index + 1}. ${step.title}\n${step.command ? `${shown(step.command)}\n` : ""}`,
      );
    tools.write(
      `\nNothing was changed. Run again with --run to do these steps. Every pnpm command then runs\nwith only the build's own settings, which --run keeps in ${buildPaths(base).manifest}.\n`,
    );
    return null;
  }

  // Every check comes before the first change.
  let lock = null;
  let facts;
  try {
    if (!exists) {
      facts = buildFacts(manifest, base, tools, true);
      facts.problems.push(...(await busyPorts(ports, facts, tools)));
      if (facts.problems.length) throw refusal(base, facts.problems);
      try {
        mkdirSync(base, { mode: 0o700 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        throw new KitError(
          `${base} appeared while this run was starting: another run may be making it. Wait for it, then run this again.`,
        );
      }
      chmodSync(base, 0o700);
      lock = acquireLock(base);
      makeFolders(base, manifest);
      writeManifest(base, manifest);
    } else {
      lock = acquireLock(base);
      manifest = ownManifest();
      facts = buildFacts(manifest, base, tools, false);
      if (!facts.problems.length) facts.problems.push(...(await busyPorts(ports, facts, tools)));
      if (facts.problems.length) throw refusal(base, facts.problems);
    }

    tools.write(header);
    const steps = buildSteps(manifest, base, tools, facts);
    for (const [index, step] of steps.entries()) {
      tools.write(`\n# ${index + 1}. ${step.title}\n`);
      if (step.done?.()) {
        tools.write("# Already done.\n");
        continue;
      }
      if (step.command) tools.write(`${shown(step.command)}\n`);
      try {
        await step.run();
      } catch (error) {
        throw new KitError(`Step ${index + 1} failed: ${error.message}`);
      }
    }
    tools.write(
      `\n${operatorSteps(manifest, base, tools.clone)}\n# ${steps.length + 1}. ${serve.title}\n${shown(serve.command)}\n`,
    );
    return { serve, lock };
  } catch (error) {
    lock?.release();
    throw error;
  }
}

function ownBuild(dir) {
  const base = path.resolve(dir);
  const problems = buildDirProblems(base);
  if (problems.length) throw refusal(base, problems);
  if (!lstatOrNull(base)) throw new KitError(`${base} does not exist. Nothing was changed.`);
  return { base, manifest: readManifest(base) };
}

export async function enableProjects(dir, tools = defaultTools()) {
  const { base, manifest } = ownBuild(dir);
  if (manifest.stage !== "container")
    throw new KitError(`The build in ${base} is not running. Start it with --run first.`);
  const facts = buildFacts(manifest, base, tools, false);
  if (facts.problems.length) throw refusal(base, facts.problems);
  const query = tools.exec("docker", [
    "exec",
    manifest.container.id,
    "psql",
    "-U",
    "rakazo",
    "-d",
    "rakazo",
    "-Atc",
    'select id from spaces order by "createdAt" desc limit 1',
  ]);
  if (query.status !== 0)
    throw new KitError(`The build's database did not answer: ${query.stderr}`);
  const space = query.stdout.trim();
  if (!space) throw new KitError("This build has no Space yet. Sign up in the app first.");
  const result = await tools.run(
    "pnpm",
    [
      "--filter",
      "@rakazo/api",
      "exec",
      "node",
      "--import",
      "tsx",
      "src/cli/admin.ts",
      "space",
      "projects",
      space,
      "enable",
    ],
    { cwd: buildPaths(base).checkout, env: buildEnvironment(manifest, base) },
  );
  return result.status ?? 1;
}

function leftovers(manifest, base, tools) {
  const paths = buildPaths(base);
  const clone = shellWord(tools.clone);
  const checkout = shellWord(paths.checkout);
  const left = [];
  const look = [];
  const advice = [];
  const state = checkoutState(manifest, base, tools);
  if (state.state === "ours") {
    left.push(`  the checkout  ${paths.checkout}`);
    look.push(`  git -C ${checkout} status --ignored --short`);
    advice.push(
      "git worktree remove deletes ignored files, such as .env.local, without asking. Look first, keep what you need, then delete the checkout by hand:",
      `  git -C ${clone} worktree unlock ${checkout}`,
      `  git -C ${clone} worktree remove ${checkout}`,
    );
  } else if (state.state === "missing")
    advice.push(
      `The checkout ${paths.checkout} is registered in ${tools.clone}, but its folder is missing. If you moved it, move it back. See what Git would forget:`,
      `  git -C ${clone} worktree prune --dry-run --verbose`,
      "Prune forgets every missing worktree of the repository, not only the kit's; it keeps the kit's checkout while Git holds it locked. To forget only the kit's checkout:",
      `  git -C ${clone} worktree unlock ${checkout}`,
      `  git -C ${clone} worktree remove ${checkout}`,
    );
  else if (state.state === "other")
    advice.push(
      `${paths.checkout} is not the checkout the kit made, and the kit left it alone: ${state.why}`,
    );
  const folders = FOLDERS.map((folder) => paths[folder]).filter((dir) => lstatOrNull(dir));
  for (const dir of folders) left.push(`  ${path.basename(dir).padEnd(12)}  ${dir}`);
  if (folders.length) look.push(`  ls -A ${folders.map(shellWord).join(" ")}`);
  left.push(`  the manifest  ${paths.manifest}, which holds the build's passwords`);
  return [
    "",
    "The kit deleted nothing on disk. These are left as they were:",
    ...left,
    "Look at what they hold:",
    ...look,
    ...advice,
    "",
  ].join("\n");
}

export function stopBuild(dir, tools = defaultTools()) {
  const { base } = ownBuild(dir);
  const lock = acquireLock(base);
  try {
    const manifest = readManifest(base);
    const state = dockerState(manifest, base, tools);
    if (!state.answered) {
      tools.write(
        `Refused, and nothing changed: Docker did not answer (${redact(state.reason)}). Start Docker, then run --stop again. See why: docker info\n`,
      );
      return 1;
    }
    const problems = stopProblems(manifest, base, state);
    if (problems.length) {
      tools.write(
        `Refused, and nothing changed. Docker holds this under the build's names or label:\n${problems.map((line) => `  - ${line}\n`).join("")}`,
      );
      return 1;
    }
    const { removed, failed } = removeDatabase(manifest, state, tools);
    for (const line of removed) tools.write(`${line}\n`);
    if (failed.length) {
      tools.write(
        `${failed.map((line) => `${line}\n`).join("")}Run --stop again once Docker can remove it.\n`,
      );
      return 1;
    }
    if (!state.container && !state.volume)
      tools.write("The build's container and volume were already gone.\n");
    manifest.stage = "stopped";
    writeManifest(base, manifest);
    tools.write(leftovers(manifest, base, tools));
    return 0;
  } finally {
    lock.release();
  }
}

function portFree(number) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(number, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function streamed(file, args, { cwd, env, detached = false } = {}) {
  const child = spawn(file, args, {
    cwd,
    env: env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached,
  });
  const out = redactingWriter((text) => process.stdout.write(text));
  const err = redactingWriter((text) => process.stderr.write(text));
  child.stdout.setEncoding("utf8").on("data", (chunk) => out.push(chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => err.push(chunk));
  const done = new Promise((resolve) => {
    child.on("error", (error) => {
      err.push(`${error.message}\n`);
      resolve({ status: 127, signal: null });
    });
    child.on("close", (status, signal) => {
      out.end();
      err.end();
      resolve({ status, signal });
    });
  });
  return { child, done };
}

function defaultTools() {
  return {
    clone: CLONE,
    exec(file, args, { cwd, env } = {}) {
      return spawnSync(file, args, {
        cwd,
        env: env ?? process.env,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
    run: (file, args, options) => streamed(file, args, options).done,
    portFree,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    write: (text) => process.stdout.write(text),
  };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        run: { type: "boolean" },
        stop: { type: "boolean" },
        "enable-projects": { type: "boolean" },
        "web-port": { type: "string" },
        "api-port": { type: "string" },
        "supervisor-port": { type: "string" },
        "db-port": { type: "string" },
        dir: { type: "string" },
        "check-image": { type: "string" },
        "no-check-image": { type: "boolean" },
      },
    });
  } catch (error) {
    throw new KitError(`${error.message}\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  if (values.stop || values["enable-projects"]) {
    if (!values.dir || positionals.length || (values.stop && values["enable-projects"]))
      throw new KitError(USAGE);
    return values.stop ? stopBuild(values.dir) : enableProjects(values.dir);
  }
  const [name, ref, ...extra] = positionals;
  if (!name || !ref || extra.length) throw new KitError(USAGE);
  if (!values.dir || !values["web-port"] || !values["api-port"])
    throw new KitError(`--dir, --web-port and --api-port are required.\n${USAGE}`);
  if (values["check-image"] && values["no-check-image"])
    throw new KitError("Pass --check-image or --no-check-image, not both.");
  const api = Number(values["api-port"]);
  const started = await startBuild({
    name,
    ref,
    dir: values.dir,
    ports: {
      web: Number(values["web-port"]),
      api,
      supervisor: Number(values["supervisor-port"] ?? api + 1),
      db: Number(values["db-port"] ?? api + 2),
    },
    checkImage: values["no-check-image"] ? "" : (values["check-image"] ?? "node:24-alpine"),
    run: values.run,
  });
  if (!started) return 0;
  const { serve, lock } = started;
  // Its own process group, so a signal to this script alone still stops every server turbo started.
  const app = streamed(serve.command[0], serve.command.slice(1), {
    cwd: serve.cwd,
    env: serve.env,
    detached: true,
  });
  let stopped = false;
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      stopped = true;
      process.kill(-app.child.pid, signal);
    });
  try {
    const { status } = await app.done;
    return stopped || status === 0 ? 0 : 1;
  } finally {
    lock.release();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(`${redact(error.message)}\n`);
    process.exitCode = 2;
  }
}
