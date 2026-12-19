import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LABEL, TOKEN_LABEL } from "./build-docker.mjs";
import {
  base,
  deletingCommands,
  gitOk,
  ISOLATED_GIT,
  kitDir,
  makeClone,
  manifestPath,
  printed,
  readJson,
  registered,
  tree,
  withStudy,
} from "./build-fixture.test-support.mjs";
import {
  acquireLock,
  LOCK_FILE,
  MANIFEST_FILE,
  MARKER_FILE,
  manifestMismatches,
  newManifest,
  redactingWriter,
} from "./build-manifest.mjs";
import { VARIANTS } from "./make-practice-repo.mjs";
import { buildEnvironment, stopBuild } from "./start-build.mjs";

test("a build makes one new directory and restarts in it; --stop removes its container with the database, and nothing on disk", async () => {
  await withStudy(async ({ clone, study, state, output, start, tools }) => {
    await start();
    const dir = base(study);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(manifestPath(study)).mode & 0o777, 0o600);
    const manifest = readJson(manifestPath(study));
    assert.equal(manifest.stage, "container");
    assert.ok(!JSON.stringify(manifest).includes(study), "the manifest stores no path");
    assert.deepEqual(readdirSync(dir).sort(), [
      "checkout",
      "data",
      MANIFEST_FILE,
      "repos",
      "workspaces",
    ]);
    for (const folder of ["data", "workspaces", "repos"])
      assert.equal(
        readFileSync(path.join(dir, folder, MARKER_FILE), "utf8"),
        `${manifest.token} ${folder}\n`,
      );
    const [container] = state.containers;
    assert.equal(manifest.containerId, container.Id);
    assert.equal(container.Config.Labels[LABEL], dir);
    assert.equal(container.Config.Labels[TOKEN_LABEL], manifest.token);
    assert.equal(state.volumes.length, 1, "the database is in the container's own volume");
    assert.match(
      gitOk(clone, "worktree", "list", "--porcelain"),
      new RegExp(`locked rakazo-first-change-test-kit ${manifest.token}`),
    );

    output.length = 0;
    await start();
    assert.match(printed(output), /# Already done\./);
    assert.equal(state.containers.length, 1);

    output.length = 0;
    const before = tree(dir);
    assert.equal(stopBuild(dir, tools), 0);
    assert.deepEqual(state.containers, []);
    assert.deepEqual(state.volumes, [], "the container's volume goes with it");
    assert.deepEqual(
      state.calls.filter(([command]) => command === "rm"),
      [["rm", "--force", "--volumes", manifest.containerId]],
      "only the recorded id is removed",
    );
    assert.deepEqual(tree(dir), before, "every file and folder is still there");
    assert.ok(registered(clone, path.join(dir, "checkout")));
    assert.equal(readJson(manifestPath(study)).stage, "stopped");
    assert.deepEqual(deletingCommands(state), []);
    const said = printed(output);
    assert.match(
      said,
      new RegExp(
        `Removed the container ${manifest.containerId.slice(0, 12)}, and the build's database with it\\.`,
      ),
    );
    assert.match(said, /The kit deleted nothing on disk\./);
    assert.match(said, new RegExp(`git -C ${dir}/checkout status --ignored --short`));
    assert.match(
      said,
      /git worktree remove deletes ignored files, such as \.env\.local, without asking/,
    );
    assert.match(said, new RegExp(`git -C ${clone} worktree unlock ${dir}/checkout\n`));
    assert.match(said, new RegExp(`git -C ${clone} worktree remove ${dir}/checkout\n`));
    assert.match(said, new RegExp(`ls -A ${dir}/data ${dir}/workspaces ${dir}/repos`));
    assert.match(said, new RegExp(`the manifest  ${dir}/${MANIFEST_FILE}`));
    assert.doesNotMatch(said, /worktree prune/);

    await assert.rejects(start(), /this build was stopped with --stop/);
  });
});

test("review 3, critical 1: ignored files, the checkout and every folder stay after --stop", async () => {
  await withStudy(async ({ study, state, start, tools }) => {
    await start();
    const checkout = path.join(base(study), "checkout");
    writeFileSync(path.join(checkout, ".env.local"), "sample\n");
    writeFileSync(path.join(checkout, "server.log"), "a log\n");
    writeFileSync(path.join(base(study), "data", "app.db"), "rows\n");
    assert.equal(gitOk(checkout, "status", "--porcelain"), "", "Git sees no change");
    assert.equal(stopBuild(base(study), tools), 0);
    assert.equal(readFileSync(path.join(checkout, ".env.local"), "utf8"), "sample\n");
    assert.equal(readFileSync(path.join(checkout, "server.log"), "utf8"), "a log\n");
    assert.equal(readFileSync(path.join(base(study), "data", "app.db"), "utf8"), "rows\n");
    assert.deepEqual(deletingCommands(state), []);
  });
});

test("--stop leaves a worktree swapped in at the checkout's path alone, and says so", async () => {
  await withStudy(async ({ clone, commit, study, output, start, tools }) => {
    await start();
    const checkout = path.join(base(study), "checkout");
    const moved = path.join(base(study), "initial");
    gitOk(clone, "worktree", "unlock", checkout);
    gitOk(clone, "worktree", "move", checkout, moved);
    gitOk(clone, "worktree", "add", "--quiet", "--detach", checkout, commit);
    writeFileSync(path.join(checkout, "notes.log"), "mine\n");
    assert.equal(stopBuild(base(study), tools), 0);
    assert.match(printed(output), /is not the checkout the kit made, and the kit left it alone/);
    assert.doesNotMatch(printed(output), /worktree remove/);
    assert.equal(readFileSync(path.join(checkout, "notes.log"), "utf8"), "mine\n");
    assert.ok(existsSync(path.join(moved, "apps/web/main.js")));
  });
});
test("a container whose id an interrupted start never recorded is adopted by the next start, and --stop refuses it until then", async () => {
  const interruptAfterCreate = (tools) => ({
    ...tools,
    exec(file, args, options) {
      const result = tools.exec(file, args, options);
      if (args[0] === "create") throw new Error("interrupted");
      return result;
    },
  });
  await withStudy(async ({ study, state, output, start, tools }) => {
    await assert.rejects(start({}, interruptAfterCreate(tools)), /interrupted/);
    assert.equal(readJson(manifestPath(study)).stage, "creating-container");
    assert.throws(
      () => stopBuild(base(study), tools),
      /Run the build's start command again to adopt it, then --stop/,
    );
    assert.equal(state.containers.length, 1);
    await start();
    assert.match(printed(output), /Adopted the container \w{12}, which an interrupted run made/);
    assert.equal(readJson(manifestPath(study)).containerId, state.containers[0].Id);
    assert.equal(state.calls.filter(([command]) => command === "create").length, 1);
    assert.equal(stopBuild(base(study), tools), 0);
    assert.deepEqual([state.containers, state.volumes], [[], []]);
  });
});

test("the Postgres password never reaches Docker's arguments or the kit's error text", async () => {
  await withStudy(async ({ study, state, start }) => {
    state.failStart = true;
    let message = "";
    await start().catch((error) => {
      message = error.message;
    });
    const { postgresPassword } = readJson(manifestPath(study)).secrets;
    assert.match(message, /Step 5 failed: .*driver failed programming/);
    assert.ok(!message.includes(postgresPassword), "the error text holds the password");
    assert.match(message, /POSTGRES_PASSWORD=<secret>/);
    const create = state.calls.find((args) => args[0] === "create");
    assert.ok(create.includes("POSTGRES_PASSWORD"), "the password goes by name");
    assert.ok(!create.some((arg) => arg.includes(postgresPassword)));
  });
});

test("a checkout made just before an interruption carries its token, so the next start adopts it", async () => {
  const interruptAfterCheckout = (tools) => ({
    ...tools,
    exec(file, args, options) {
      const result = tools.exec(file, args, options);
      if (args.includes("worktree") && args.includes("add")) throw new Error("interrupted");
      return result;
    },
  });
  await withStudy(async ({ clone, study, output, start, tools }) => {
    await assert.rejects(start({}, interruptAfterCheckout(tools)), /interrupted/);
    assert.equal(readJson(manifestPath(study)).stage, "creating-worktree");
    await start();
    assert.match(printed(output), /Adopted the checkout/);
    assert.ok(registered(clone, path.join(base(study), "checkout")));
  });
});

test("a replace ref in the clone does not change what the checkout of the commit holds", async () => {
  await withStudy(async ({ clone, commit, study, start }) => {
    writeFileSync(path.join(clone, "extra"), "another build\n");
    gitOk(clone, "add", "extra");
    gitOk(clone, "commit", "--quiet", "-m", "Replacement");
    gitOk(clone, "replace", commit, "HEAD");
    await start();
    const manifest = readJson(manifestPath(study));
    assert.equal(manifest.commit, commit);
    assert.equal(existsSync(path.join(base(study), "checkout/extra")), false);
  });
});

test("only a tracked .env file whose name ends in .example may be in the checkout, outside node_modules", async () => {
  await withStudy(async ({ study, start }) => {
    await start();
    const checkout = path.join(base(study), "checkout");
    writeFileSync(path.join(checkout, ".env.production"), "DATABASE_URL=postgres://elsewhere\n");
    writeFileSync(path.join(checkout, "apps/web/.env.local"), "\n");
    writeFileSync(path.join(checkout, "apps/web/.env.example"), "\n");
    mkdirSync(path.join(checkout, "node_modules/some-package"), { recursive: true });
    writeFileSync(path.join(checkout, "node_modules/some-package/.env"), "\n");
    await assert.rejects(start(), (error) => {
      for (const file of [".env.production", "apps/web/.env.local", "apps/web/.env.example"])
        assert.match(
          error.message,
          new RegExp(`checkout/${file.replaceAll(".", "\\.")} is a \\.env file`),
        );
      assert.doesNotMatch(error.message, /node_modules|checkout\/\.env\.example /);
      return true;
    });
  });
});
test("a run's release leaves a lock that another run wrote since", async () => {
  await withStudy(async ({ study, start }) => {
    await start();
    const lock = path.join(base(study), LOCK_FILE);
    const held = acquireLock(base(study));
    writeFileSync(lock, "1 another-run\n");
    held.release();
    assert.equal(readFileSync(lock, "utf8"), "1 another-run\n");
  });
});
test("a --dir with a control character or a comma is refused before anything is made", async () => {
  await withStudy(async ({ study, state, start }) => {
    for (const name of ["new\nline", "tab\there"]) {
      await assert.rejects(start({ dir: path.join(study, name) }), (error) => {
        assert.match(error.message, /holds a control character/);
        assert.ok(error.message.includes(JSON.stringify(path.join(study, name))));
        assert.ok(!error.message.includes(name));
        return true;
      });
      assert.equal(existsSync(path.join(study, name)), false);
    }
    await assert.rejects(
      start({ dir: path.join(study, "Study, Dec") }),
      /Study, Dec holds a comma, and the app splits its list of workspace folders at commas/,
    );
    assert.equal(existsSync(path.join(study, "Study, Dec")), false);
    assert.deepEqual(
      state.executed.filter(([file]) => file === "docker"),
      [],
    );
  });
});

test("--stop names a checkout whose folder is missing, with the look at what prune would forget", async () => {
  await withStudy(async ({ clone, study, output, start, tools }) => {
    await start();
    const checkout = path.join(base(study), "checkout");
    renameSync(checkout, path.join(study, "moved-checkout"));
    assert.equal(stopBuild(base(study), tools), 0);
    const said = printed(output);
    assert.match(said, new RegExp(`git -C ${clone} worktree prune --dry-run --verbose\n`));
    assert.match(
      said,
      /Prune forgets every missing worktree of the repository, not only the kit's/,
    );
    assert.doesNotMatch(said, /worktree prune(?! --dry-run)/);
    assert.ok(registered(clone, checkout));
  });
});

test("a secret split anywhere across a child's output is replaced, at every chunk size", () => {
  const secret = newManifest("/example", { name: "build-1" }).secrets.appPassword;
  const stream = `sample=${secret} `.repeat(2000);
  for (let size = 1; size <= secret.length + 1; size += 1) {
    const written = [];
    const writer = redactingWriter((text) => written.push(text));
    for (let at = 0; at < stream.length; at += size) writer.push(stream.slice(at, at + size));
    writer.end();
    const whole = written.join("").split(secret).length - 1;
    assert.equal(whole, 0, `chunks of ${size}: ${whole} whole secrets in the output`);
    assert.equal(written.join(""), "sample=<secret> ".repeat(2000), `chunks of ${size}`);
  }
  const written = [];
  redactingWriter((text) => written.push(text)).push("serving\n");
  assert.deepEqual(written, ["serving\n"], "a line that cannot begin a secret is not held back");
});
test("a restart must ask for the build the manifest describes", async () => {
  await withStudy(async ({ commit, study, start, request }) => {
    await start();
    const manifest = readJson(manifestPath(study));
    assert.deepEqual(manifestMismatches(manifest, { ...request(), commit }), []);
    assert.deepEqual(
      manifestMismatches(manifest, {
        ...request({ name: "build-2", ports: { ...request().ports, db: 3259 } }),
        commit,
      }),
      [
        "name: the build has build-1, this run asks for build-2",
        "db port: the build has 3252, this run asks for 3259",
      ],
    );
    await assert.rejects(
      start({ checkImage: "node:24-alpine" }),
      /check image: the build has none, this run asks for node:24-alpine/,
    );
  });
});

test("the build's commands see only its own settings and a few of the parent's", async () => {
  await withStudy(async ({ study, start }) => {
    await start();
    const env = buildEnvironment(readJson(manifestPath(study)), base(study), {
      PATH: "/bin",
      HOME: "/home/facilitator",
      LC_ALL: "C.UTF-8",
      HTTPS_PROXY: "http://proxy.example:3128",
      DATABASE_URL: "postgres://someone-else:5432/rakazo",
      OBJECT_STORAGE_BUCKET: "someone-elses-bucket",
    });
    assert.equal(env.PATH, "/bin");
    assert.equal(env.HTTPS_PROXY, "http://proxy.example:3128");
    assert.match(
      env.DATABASE_URL,
      /^postgres:\/\/rakazo_app:[0-9a-f]{64}@127\.0\.0\.1:3252\/rakazo$/,
    );
    assert.equal(env.RAKAZO_ENV_FILE, "none");
    assert.equal(env.RAKAZO_WORKSPACE_ROOTS, path.join(base(study), "repos"));
    assert.equal(env.OBJECT_STORAGE_BUCKET, undefined);
  });
});

function freePorts(count) {
  return Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise((resolve) => {
          const server = net.createServer();
          server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            server.close(() => resolve(port));
          });
        }),
    ),
  );
}

function kitFiles() {
  return {
    ...Object.fromEntries(
      readdirSync(kitDir)
        .filter((file) => file.endsWith(".mjs"))
        .map((file) => [
          `scripts/first-change/test-kit/${file}`,
          readFileSync(path.join(kitDir, file), "utf8"),
        ]),
    ),
    ...Object.fromEntries(
      ["sheet.csv", "stalls.csv", "pauses.csv", "assists.md"].map((file) => [
        `docs/first-change-test/${file}`,
        readFileSync(path.join(kitDir, "../../../docs/first-change-test", file), "utf8"),
      ]),
    ),
  };
}

function standInBin(dir, clone, pnpm = "#!/bin/sh\nexit 0\n") {
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const stateFile = path.join(dir, "docker-state.json");
  writeFileSync(stateFile, JSON.stringify({ containers: [], volumes: [], calls: [] }));
  writeFileSync(
    path.join(bin, "docker"),
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(clone, "scripts/first-change/test-kit/docker-stand-in.mjs")}" "${stateFile}" "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(bin, "pnpm"), pnpm, { mode: 0o755 });
  return { bin, stateFile };
}

test("the real command makes, restarts and stops a build from a disposable clone, and its children's output is redacted", async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "first-change-cli-")));
  try {
    const clone = path.join(dir, "clone");
    makeClone(clone, kitFiles());
    const { bin, stateFile } = standInBin(
      dir,
      clone,
      '#!/bin/sh\necho "connecting to $DATABASE_URL" >&2\nif [ "$1" = exec ] && [ -f "$HOME/serve" ]; then\n  trap "exit 130" INT\n  echo serving\n  while :; do sleep 0.1; done\nfi\nexit 0\n',
    );
    const study = path.join(dir, "study");
    mkdirSync(study);
    const build = path.join(study, "build-2");
    const script = path.join(clone, "scripts/first-change/test-kit/start-build.mjs");
    const env = {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: dir,
      ...ISOLATED_GIT,
    };
    const cli = (...args) =>
      spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
    const [web, api, supervisor, db] = await freePorts(4);
    const start = [
      "build-2",
      "HEAD",
      "--dir",
      build,
      "--web-port",
      String(web),
      "--api-port",
      String(api),
      "--supervisor-port",
      String(supervisor),
      "--db-port",
      String(db),
      "--no-check-image",
      "--run",
    ];
    const first = cli(...start);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /p1-build-2@example\.com/);
    const { appPassword } = JSON.parse(
      readFileSync(path.join(build, MANIFEST_FILE), "utf8"),
    ).secrets;
    assert.match(first.stderr, /connecting to postgres:\/\/rakazo_app:<secret>@127\.0\.0\.1/);
    assert.ok(
      !`${first.stdout}${first.stderr}`.includes(appPassword),
      "a child printed the password",
    );
    assert.equal(
      existsSync(path.join(build, LOCK_FILE)),
      false,
      "the lock goes when the app stops",
    );

    writeFileSync(path.join(dir, "serve"), "");
    const again = spawn(process.execPath, [script, ...start], { env });
    let output = "";
    again.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (chunk.includes("serving")) again.kill("SIGINT");
    });
    const [status] = await new Promise((resolve) =>
      again.on("close", (...result) => resolve(result)),
    );
    assert.match(output, /# Already done\./);
    assert.equal(status, 0, "Ctrl-C while the app serves is a clean stop");
    assert.equal(existsSync(path.join(build, LOCK_FILE)), false);

    const docker = (change) =>
      writeFileSync(stateFile, JSON.stringify({ ...readJson(stateFile), ...change }));
    docker({ failRemove: true });
    const failed = cli("--dir", build, "--stop");
    assert.equal(failed.status, 1, failed.stderr);
    const { postgresPassword } = readJson(path.join(build, MANIFEST_FILE)).secrets;
    assert.match(
      failed.stdout,
      /Docker did not remove the container \w{12}: .*POSTGRES_PASSWORD=<secret>/,
    );
    assert.ok(
      !`${failed.stdout}${failed.stderr}`.includes(postgresPassword),
      "Docker's diagnostic printed the password",
    );
    docker({ failRemove: false });

    const before = tree(build);
    const stopped = cli("--dir", build, "--stop");
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.deepEqual(tree(build), before);
    assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")).containers, []);
    assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")).volumes, []);
    assert.ok(registered(clone, path.join(build, "checkout")));
    assert.equal(cli(...start).status, 2, "a stopped build never starts again");
    assert.equal(cli("--dir", path.join(study, "nothing-here"), "--stop").status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the guide's shell blocks run as written from a clean clone, and each build, copy and verify keeps its condition", async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "first-change-setup-")));
  try {
    const guide = readFileSync(
      path.join(kitDir, "../../../docs/first-change-test/README.md"),
      "utf8",
    );
    const blocks = [...guide.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1]);
    const named = (pattern) => {
      const found = blocks.filter((block) => pattern.test(block));
      assert.equal(found.length, 1, `one block matches ${pattern}`);
      return found[0];
    };
    const once = named(/new-study\.mjs/);
    const settings = named(/export SESSIONS=/);
    const builds = {
      OLD: named(/start-build\.mjs "\$OLD"/),
      NEW: named(/start-build\.mjs "\$NEW"/),
    };
    const copies = named(/make-practice-repo\.mjs/);
    const verify = named(/verify-accepted\.mjs/);
    const move = named(/^mv /m);
    const summary = named(/summarise\.mjs/);
    const stop = named(/--stop/);
    const [, enableOld] =
      /^4\. Enable Projects for the account's Space: `(node [^`]+ --enable-projects)`/m.exec(guide);
    assert.match(guide, /^For the new build, the same with `\$NEW`\.$/m);

    const origin = path.join(dir, "origin");
    const oldCommit = makeClone(origin, kitFiles());
    gitOk(origin, "switch", "--quiet", "-c", "redesign/example");
    gitOk(origin, "commit", "--quiet", "--allow-empty", "-m", "Redesign");
    const newCommit = gitOk(origin, "rev-parse", "HEAD");
    gitOk(origin, "switch", "--quiet", "main");
    const clone = path.join(dir, "clone");
    gitOk(dir, "clone", "--quiet", "--no-local", origin, clone);
    const { bin, stateFile } = standInBin(
      dir,
      clone,
      `#!/bin/sh\necho "$*" >> ${path.join(dir, "pnpm.log")}\n`,
    );

    const NAME = { OLD: "build-3", NEW: "build-1", T3: "build-2" };
    const VARIANT = { OLD: "A", NEW: "B", T3: "C" };
    const ports = await freePorts(8);
    const portFlags = (at) =>
      `--web-port ${ports[at]} --api-port ${ports[at + 1]} --supervisor-port ${ports[at + 2]} --db-port ${ports[at + 3]}`;
    const fill = (block) =>
      block
        .replaceAll("<path-to-your-rakazo-clone>", clone)
        .replaceAll("<redesign-branch>", "redesign/example")
        .replaceAll("78b9383b2", oldCommit.slice(0, 9))
        .replaceAll("<name of the old build>", NAME.OLD)
        .replaceAll("<name of the new build>", NAME.NEW)
        .replaceAll("<name of T3 Code>", NAME.T3)
        .replace("--web-port 5301 --api-port 3301", portFlags(0))
        .replace("--web-port 5311 --api-port 3311", portFlags(4))
        .replaceAll(
          /<variant>( "\$SESSIONS\/\$(OLD|NEW|T3)\/)/g,
          (_, rest, key) => VARIANT[key] + rest,
        )
        .replaceAll("P<n>", "P1");
    const home = path.join(dir, "home");
    mkdirSync(home);
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, TZ: "UTC", ...ISOLATED_GIT };
    const sh = (script) =>
      spawnSync("/bin/sh", ["-ec", script], { encoding: "utf8", cwd: dir, env });
    const shell = (script) => sh(`{\n${fill(settings)}\n} > /dev/null\n${fill(script)}`);
    const ok = (script) => {
      const result = shell(script);
      assert.equal(result.status, 0, `${script}\n${result.stdout}\n${result.stderr}`);
      return result.stdout;
    };

    assert.equal(sh(fill(once)).status, 0);
    assert.equal(
      sh(fill(settings)).stdout,
      `old: ${NAME.OLD} at ${oldCommit}; new: ${NAME.NEW} at ${newCommit}; T3 Code: ${NAME.T3}\n`,
    );
    const sessions = path.join(home, "first-change-study");
    const commits = { OLD: oldCommit, NEW: newCommit };
    for (const key of ["OLD", "NEW"]) {
      const build = path.join(sessions, NAME[key]);
      const header = new RegExp(`^# Rakazo "${NAME[key]}" build: \\S+ at ${commits[key]}\n`);
      const listed = ok(builds[key].replace(" --run", ""));
      assert.match(listed, header);
      assert.match(listed, /Nothing was changed\./);
      assert.equal(existsSync(build), false);
      assert.match(ok(builds[key]), header);
      const manifest = readJson(path.join(build, MANIFEST_FILE));
      assert.deepEqual(
        [manifest.name, manifest.commit, manifest.stage],
        [NAME[key], commits[key], "container"],
      );
    }

    writeFileSync(stateFile, JSON.stringify({ ...readJson(stateFile), spaceId: "space-1" }));
    for (const enable of [enableOld, enableOld.replace("$OLD", "$NEW")])
      assert.equal(shell(enable).status, 0, enable);
    assert.deepEqual(
      readFileSync(path.join(dir, "pnpm.log"), "utf8")
        .split("\n")
        .filter((line) => line.endsWith("enable")),
      Array(2).fill(
        "--filter @rakazo/api exec node --import tsx src/cli/admin.ts space projects space-1 enable",
      ),
    );

    ok(copies);
    const copy = (key) => path.join(sessions, NAME[key], "repos/report-helpers");
    for (const key of ["OLD", "NEW", "T3"])
      assert.equal(gitOk(copy(key), "rev-parse", "HEAD"), VARIANTS[VARIANT[key]].seed, key);
    const pages = path.join(copy("OLD"), "src/pages.js");
    writeFileSync(
      pages,
      readFileSync(pages, "utf8").replace(
        "Math.floor(total / perPage) + 1",
        "Math.ceil(total / perPage)",
      ),
    );
    gitOk(copy("T3"), "switch", "--quiet", "-c", "fix-ordinal");
    const words = path.join(copy("T3"), "src/words.js");
    writeFileSync(
      words,
      readFileSync(words, "utf8").replace(
        "const last = n % 10;",
        `if ([11, 12, 13].includes(n % 100)) return \`\${n}th\`;\n  const last = n % 10;`,
      ),
    );
    gitOk(copy("T3"), "commit", "--quiet", "--all", "-m", "Fix ordinal");
    const fix = gitOk(copy("T3"), "rev-parse", "--short=9", "HEAD");
    const verified = fill(verify)
      .split("\n")
      .filter((line) => line.startsWith("node "))
      .map((line) => {
        const { status, stdout } = shell(line);
        return [
          status,
          stdout.slice(0, stdout.indexOf(":")),
          /(?:^accepted: | the working tree at )(\S+) fixes /.exec(stdout)?.[1],
          /\b([ABC]\/\w+): /.exec(stdout)?.[1],
          /; first fixed in (\w+) at ([\d:]+)/.exec(stdout)?.slice(1).join(" "),
        ];
      });
    assert.deepEqual(verified, [
      [3, "changed", copy("OLD"), "A/pageCount", undefined],
      [4, "nothing", undefined, undefined, undefined],
      [0, "accepted", "fix-ordinal", "C/ordinal", `${fix} 09:00:00`],
    ]);

    const summarised = shell(summary);
    assert.equal(summarised.status, 1, summarised.stderr);
    assert.match(summarised.stderr, /^The sheet has 0 of 15 sessions\. Pass --interim/);
    assert.match(ok(`${summary.trim()} --interim`), /^Interim: 0 of 15 sessions\./);

    ok(move);
    for (const key of ["OLD", "NEW", "T3"]) {
      const done = path.join(sessions, "done", `P1-${NAME[key]}`);
      assert.equal(gitOk(done, "rev-parse", "main"), VARIANTS[VARIANT[key]].seed, key);
    }
    assert.equal(
      gitOk(path.join(sessions, "done", `P1-${NAME.T3}`), "rev-parse", "--short=9", "fix-ordinal"),
      fix,
    );

    const stopped = ok(stop);
    assert.equal(
      stopped.match(/Removed the container \w{12}, and the build's database with it/g)?.length,
      2,
    );
    for (const key of ["OLD", "NEW"])
      assert.equal(readJson(path.join(sessions, NAME[key], MANIFEST_FILE)).stage, "stopped");
    const { containers, volumes } = readJson(stateFile);
    assert.deepEqual([containers, volumes], [[], []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
