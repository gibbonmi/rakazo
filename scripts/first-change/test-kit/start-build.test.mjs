import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LABEL, TOKEN_LABEL } from "./build-docker.mjs";
import {
  acquireLock,
  LOCK_FILE,
  MANIFEST_FILE,
  MARKER_FILE,
  manifestMismatches,
  redactingWriter,
} from "./build-manifest.mjs";
import { docker } from "./docker-stand-in.mjs";
import { buildEnvironment, startBuild, stopBuild } from "./start-build.mjs";

const kitDir = path.dirname(fileURLToPath(import.meta.url));
const ISOLATED_GIT = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const IDENTITY = {
  GIT_AUTHOR_NAME: "Kit",
  GIT_AUTHOR_EMAIL: "kit@example.com",
  GIT_AUTHOR_DATE: "2026-01-05T09:00:00Z",
  GIT_COMMITTER_NAME: "Kit",
  GIT_COMMITTER_EMAIL: "kit@example.com",
  GIT_COMMITTER_DATE: "2026-01-05T09:00:00Z",
};

function git(cwd, ...args) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...ISOLATED_GIT, ...IDENTITY },
  });
}

function gitOk(cwd, ...args) {
  const result = git(cwd, ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function makeClone(clone, files = {}) {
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

function standInTools(clone, state, output) {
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

async function withStudy(body, files) {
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

const base = (study) => path.join(study, "build-1");
const manifestPath = (study) => path.join(base(study), MANIFEST_FILE);
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => {
  writeFileSync(file, JSON.stringify(value));
  chmodSync(file, 0o600);
};
const editManifest = (study, edit) => {
  const manifest = readJson(manifestPath(study));
  edit(manifest);
  writeJson(manifestPath(study), manifest);
};
const registered = (clone, dir) =>
  gitOk(clone, "worktree", "list", "--porcelain").split("\n").includes(`worktree ${dir}`);
const printed = (output) => output.join("");
const tree = (dir) =>
  readdirSync(dir, { recursive: true })
    .sort()
    .map((entry) => {
      const stat = lstatSync(path.join(dir, entry));
      return `${entry} ${stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "link" : "file"}`;
    });
const deletingCommands = (state) =>
  state.executed.filter(
    ([file, ...args]) =>
      ["rm", "rmdir", "unlink", "mv"].includes(file) ||
      (file === "git" &&
        args.includes("worktree") &&
        !args.includes("add") &&
        !args.includes("list")),
  );

test("a build makes one new directory and restarts in it; --stop removes its container and volume, and nothing on disk", async () => {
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
        `${manifest.token}\n`,
      );
    const [container] = state.containers;
    assert.equal(container.Config.Labels[LABEL], dir);
    assert.equal(container.Config.Labels[TOKEN_LABEL], manifest.token);
    const volume = `${manifest.container.name}-data`;
    assert.deepEqual(state.volumes, [
      { Name: volume, Labels: { [LABEL]: dir, [TOKEN_LABEL]: manifest.token }, Driver: "local" },
    ]);
    assert.deepEqual(
      container.Mounts,
      [{ Type: "volume", Name: volume, Destination: "/var/lib/postgresql" }],
      "the database is in the named volume, and no anonymous volume is made",
    );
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
    assert.deepEqual(state.volumes, []);
    assert.deepEqual(tree(dir), before, "every file and folder is still there");
    assert.ok(registered(clone, path.join(dir, "checkout")));
    assert.equal(readJson(manifestPath(study)).stage, "stopped");
    assert.deepEqual(deletingCommands(state), []);
    const said = printed(output);
    assert.match(said, /Removed the container first-change-build-1-\w+ \(\w{12}\)\./);
    assert.match(said, new RegExp(`Removed the database volume ${volume}\\.`));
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

test("review 3, critical 1: a worktree swapped in at the checkout's path is refused, and both worktrees stay", async () => {
  await withStudy(async ({ clone, commit, study, output, start, tools }) => {
    await start();
    const checkout = path.join(base(study), "checkout");
    const moved = path.join(base(study), "initial");
    // Git keeps the kit's checkout locked, so it must be unlocked before it can be moved.
    gitOk(clone, "worktree", "unlock", checkout);
    gitOk(clone, "worktree", "move", checkout, moved);
    gitOk(clone, "worktree", "add", "--quiet", "--detach", checkout, commit);
    writeFileSync(path.join(checkout, "notes.log"), "mine\n");
    await assert.rejects(start(), /Git holds no lock on it with this build's token/);
    assert.equal(stopBuild(base(study), tools), 0);
    assert.match(printed(output), /is not the checkout the kit made, and the kit left it alone/);
    assert.doesNotMatch(printed(output), /worktree remove/);
    assert.equal(readFileSync(path.join(checkout, "notes.log"), "utf8"), "mine\n");
    assert.ok(existsSync(path.join(moved, "apps/web/main.js")));
  });
});

test("a folder at the checkout's path that is not the kit's worktree is refused, even when Git's record is the kit's", async () => {
  await withStudy(async ({ study, start }) => {
    await start();
    const checkout = path.join(base(study), "checkout");
    renameSync(checkout, path.join(base(study), "elsewhere"));
    mkdirSync(checkout);
    await assert.rejects(start(), /the folder there is not the worktree the kit made/);
    assert.deepEqual(readdirSync(checkout), []);
  });
});

test("review 3, critical 1: a data folder swapped in at the same path is refused, empty or not", async () => {
  await withStudy(async ({ study, start }) => {
    await start();
    const data = path.join(base(study), "data");
    renameSync(data, path.join(base(study), "saved"));
    mkdirSync(data);
    await assert.rejects(
      start(),
      /data does not hold this build's marker, so the kit did not make it/,
    );
    writeFileSync(path.join(data, "someone-else.txt"), "keep\n");
    await assert.rejects(start(), /data does not hold this build's marker/);
    assert.equal(readFileSync(path.join(data, "someone-else.txt"), "utf8"), "keep\n");
    rmSync(data, { recursive: true });
    await assert.rejects(start(), /data is missing\. If you moved it, move it back/);
  });
});

test("review 3, high 4: --stop finds the container in Docker, never from the stage, and refuses a contradictory record", async () => {
  const refusedAndUnchanged = async (edit, said) =>
    withStudy(async ({ study, state, output, start, tools }) => {
      await start();
      edit({ study, state });
      const manifest = readFileSync(manifestPath(study), "utf8");
      const containers = JSON.stringify(state.containers);
      let code;
      try {
        code = stopBuild(base(study), tools);
      } catch (error) {
        code = 2;
        output.push(error.message);
      }
      assert.notEqual(code, 0);
      assert.match(printed(output), said);
      assert.equal(
        readFileSync(manifestPath(study), "utf8"),
        manifest,
        "the manifest is unchanged",
      );
      assert.equal(JSON.stringify(state.containers), containers, "the container is untouched");
      assert.equal(state.volumes.length, 1, "the volume is untouched");
    });
  await refusedAndUnchanged(
    ({ study }) => editManifest(study, (m) => Object.assign(m, { stage: "worktree" })),
    /its stage is worktree, but it records a container id/,
  );
  await refusedAndUnchanged(
    ({ study }) =>
      editManifest(study, (m) => {
        m.stage = "creating-container";
        m.container.id = null;
      }),
    /Refused, and nothing changed\..*the manifest records none: an interrupted start may have made it/s,
  );
  await refusedAndUnchanged(
    ({ study }) => editManifest(study, (m) => Object.assign(m.container, { id: "2".repeat(64) })),
    /Docker's container first-change-build-1-\w+ is \w{12}, but the manifest records 222222222222/,
  );
  await refusedAndUnchanged(
    ({ state }) => Object.assign(state.containers[0].Config.Labels, { [LABEL]: "/elsewhere" }),
    /does not carry the label rakazo\.first-change-kit=/,
  );
  await refusedAndUnchanged(
    ({ state }) => Object.assign(state, { answering: false }),
    /Refused, and nothing changed: Docker did not answer/,
  );
  await refusedAndUnchanged(({ state }) => {
    state.containers[0].Name = "/renamed";
  }, /container \w{12}, named renamed, carries this build's label but not its name/);
  await refusedAndUnchanged(
    ({ state }) => Object.assign(state.volumes[0].Labels, { [TOKEN_LABEL]: "0".repeat(64) }),
    /volume first-change-build-1-\w+-data does not carry this build's labels/,
  );
});

test("a container a failed start left behind is adopted by the next start, and --stop refuses it until then", async () => {
  await withStudy(async ({ study, state, output, start, tools }) => {
    state.failRun = "after-create";
    await assert.rejects(start(), /Step 4 failed/);
    assert.equal(readJson(manifestPath(study)).stage, "creating-container");
    assert.equal(stopBuild(base(study), tools), 1);
    assert.match(printed(output), /Run the build's start command again to adopt it, then --stop/);
    assert.equal(state.containers.length, 1);
    state.failRun = null;
    await start();
    assert.match(printed(output), /Adopted container first-change-build-1-/);
    assert.equal(readJson(manifestPath(study)).container.id, state.containers[0].Id);
    assert.equal(state.volumes.length, 1, "the volume made before the failed run is used again");
    assert.equal(stopBuild(base(study), tools), 0);
    assert.deepEqual([state.containers, state.volumes], [[], []]);
  });
});

test("the Postgres password never reaches Docker's arguments or the kit's error text", async () => {
  await withStudy(async ({ study, state, start }) => {
    state.failRun = "after-create";
    let message = "";
    await start().catch((error) => {
      message = error.message;
    });
    const { postgresPassword } = readJson(manifestPath(study)).secrets;
    assert.match(message, /Step 4 failed: .*driver failed programming/);
    assert.ok(!message.includes(postgresPassword), "the error text holds the password");
    assert.match(message, /POSTGRES_PASSWORD=<secret>/);
    const run = state.calls.find((args) => args[0] === "run");
    assert.ok(run.includes("POSTGRES_PASSWORD"), "the password goes by name");
    assert.ok(!run.some((arg) => arg.includes(postgresPassword)));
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

test("a restart refuses a checkout whose tracked files differ from the build's commit", async () => {
  await withStudy(async ({ study, start }) => {
    await start();
    const file = path.join(base(study), "checkout", "apps/web/main.js");
    writeFileSync(file, "export const changed = true;\n");
    await assert.rejects(
      start(),
      /has changes to tracked files, so it is not the build's commit: apps\/web\/main\.js/,
    );
  });
});

test("only a tracked .env file whose name ends in .example may be in the checkout, outside node_modules", async () => {
  await withStudy(
    async ({ study, start }) => {
      await start().catch(() => {});
      await assert.rejects(start(), (error) => {
        assert.match(error.message, /checkout\/\.env\.development is a \.env file/);
        return true;
      });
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
    },
    { ".env.development": "PORT=1\n" },
  );
});

test("one run works on a build at a time, and a lock left by an ended run is named, never cleared", async () => {
  await withStudy(async ({ study, start, tools }) => {
    await start();
    const held = acquireLock(base(study));
    await assert.rejects(
      start(),
      new RegExp(`Another run of the kit, process ${process.pid}, holds .*${LOCK_FILE}`),
    );
    assert.throws(() => stopBuild(base(study), tools), /Another run of the kit/);
    held.release();
    const ended = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    }).stdout;
    const lock = path.join(base(study), LOCK_FILE);
    writeFileSync(lock, `${ended} 00\n`);
    await assert.rejects(
      start(),
      new RegExp(
        `was left by process ${ended}, which has ended\\..*then clear the lock: rm ${lock}`,
      ),
    );
    assert.equal(readFileSync(lock, "utf8"), `${ended} 00\n`, "the kit leaves the lock alone");
  });
});

test("a --dir with a control character is refused before anything is made", async () => {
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
    assert.deepEqual(
      state.executed.filter(([file]) => file === "docker"),
      [],
    );
  });
});

test("a manifest that is a link is refused, as is one that others can read", async () => {
  await withStudy(async ({ study, state, start, tools }) => {
    await start();
    const manifest = manifestPath(study);
    const real = path.join(study, "real-manifest.json");
    renameSync(manifest, real);
    symlinkSync(real, manifest);
    await assert.rejects(start(), /first-change-build\.json is not a regular file/);
    assert.throws(() => stopBuild(base(study), tools), /is not a regular file/);
    rmSync(manifest);
    renameSync(real, manifest);
    chmodSync(manifest, 0o644);
    const fix = new RegExp(`has mode 644.*chmod 600 ${manifest}`, "s");
    await assert.rejects(start(), fix);
    assert.throws(() => stopBuild(base(study), tools), fix);
    assert.equal(state.containers.length, 1);
  });
});

test("a checkout whose folder is missing is named, with the look at what prune would forget", async () => {
  await withStudy(async ({ clone, study, output, start, tools }) => {
    await start();
    const checkout = path.join(base(study), "checkout");
    renameSync(checkout, path.join(study, "moved-checkout"));
    await assert.rejects(
      start(),
      /is registered in .*, but its folder is missing\. If you moved it, move it back/,
    );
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

test("a secret split across two chunks of a child's output is still replaced", () => {
  const secret = "a".repeat(64);
  return withStudy(async ({ study, start }) => {
    await start();
    const { appPassword } = readJson(manifestPath(study)).secrets;
    const written = [];
    const writer = redactingWriter((text) => written.push(text));
    writer.push(`postgres://rakazo_app:${appPassword.slice(0, 20)}`);
    writer.push(`${appPassword.slice(20)}@127.0.0.1/rakazo\nnext`);
    writer.end();
    assert.equal(written.join(""), "postgres://rakazo_app:<secret>@127.0.0.1/rakazo\nnext");
    assert.ok(!written.join("").includes(secret));
  });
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

test("the launcher deletes nothing on disk: no recursive delete, no unlink but its own lock, no rmdir, no worktree remove or prune", () => {
  for (const file of ["start-build.mjs", "build-manifest.mjs", "build-docker.mjs"]) {
    const text = readFileSync(path.join(kitDir, file), "utf8");
    assert.doesNotMatch(
      text,
      /\brmSync\b|\brmdirSync\b|\brmdir\(|\bfs\.rm\b|recursive|--force|"-f"|force:|rimraf/,
      file,
    );
    assert.doesNotMatch(
      text,
      /["'](remove|prune|move)["']/,
      `${file} runs a Git worktree command that deletes`,
    );
    assert.doesNotMatch(
      text,
      /worktree prune(?! --dry-run)/,
      `${file} prints a prune that forgets`,
    );
    const unlinks = text.match(/\bunlink\w*\([^)]*\)/g) ?? [];
    assert.deepEqual(unlinks, file === "build-manifest.mjs" ? ["unlinkSync(file)"] : [], file);
  }
  const manifestModule = readFileSync(path.join(kitDir, "build-manifest.mjs"), "utf8");
  assert.match(
    manifestModule,
    /if \(stat\?\.isFile\(\) && readFileSync\(file, "utf8"\) === mine\) unlinkSync\(file\);/,
  );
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

test("the guide's shell blocks run as written from a clean clone: set-up, each condition's practice copy and verify, the move, and --stop", () => {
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
    const builds = [named(/start-build\.mjs "\$OLD"/), named(/start-build\.mjs "\$NEW"/)];
    const copies = named(/make-practice-repo\.mjs/);
    const verify = named(/verify-accepted\.mjs/);
    const move = named(/^mv /m);
    const stop = named(/--stop/);
    for (const condition of ["OLD", "NEW", "T3"]) {
      assert.match(copies, new RegExp(`"\\$SESSIONS/\\$${condition}/repos/report-helpers"`));
      assert.match(
        verify,
        new RegExp(`verify-accepted\\.mjs "\\$SESSIONS/\\$${condition}/repos/report-helpers"`),
      );
    }

    const origin = path.join(dir, "origin");
    const oldCommit = makeClone(origin, kitFiles());
    gitOk(origin, "switch", "--quiet", "-c", "redesign/example");
    gitOk(origin, "commit", "--quiet", "--allow-empty", "-m", "Redesign");
    const newCommit = gitOk(origin, "rev-parse", "HEAD");
    gitOk(origin, "switch", "--quiet", "main");
    const clone = path.join(dir, "clone");
    gitOk(dir, "clone", "--quiet", "--no-local", origin, clone);
    const { bin } = standInBin(dir, clone);

    const fill = (block) =>
      block
        .replaceAll("<path-to-your-rakazo-clone>", clone)
        .replaceAll("<redesign-branch>", "redesign/example")
        .replaceAll("78b9383b2", oldCommit.slice(0, 9))
        .replaceAll("<name of the old build>", "build-3")
        .replaceAll("<name of the new build>", "build-1")
        .replaceAll("<name of T3 Code>", "build-2")
        .replaceAll("<variant>", "A")
        .replaceAll("P<n>", "P1")
        .replaceAll(" --run", "");
    const home = path.join(dir, "home");
    mkdirSync(home);
    const shell = (script) =>
      spawnSync("/bin/sh", ["-ec", script], {
        encoding: "utf8",
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...ISOLATED_GIT },
      });
    const ok = (script) => {
      const result = shell(`${fill(settings)}\n${fill(script)}`);
      assert.equal(result.status, 0, `${script}\n${result.stdout}\n${result.stderr}`);
      return result.stdout;
    };
    const setUp = shell(fill(once));
    assert.equal(setUp.status, 0, setUp.stderr);
    const listed = builds.map(ok).join("\n");
    assert.match(listed, new RegExp(`"build-3" build: .* at ${oldCommit}`));
    assert.match(listed, new RegExp(`"build-1" build: .* at ${newCommit}`));
    assert.match(listed, /Nothing was changed\./);
    const sessions = path.join(home, "first-change-study");
    assert.ok(existsSync(path.join(sessions, "pauses.csv")));
    assert.equal(existsSync(path.join(sessions, "build-1")), false);

    for (const name of ["build-3", "build-1"])
      mkdirSync(path.join(sessions, name, "repos"), { recursive: true });
    ok(copies);
    const verified = shell(`${fill(settings)}\n${fill(verify).replaceAll("\n", " || true\n")}`);
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(
      verified.stdout,
      `old: build-3 at ${oldCommit}; new: build-1 at ${newCommit}; T3 Code: build-2\n${"nothing: no commit after the seed and no fix in a working tree\n".repeat(3)}`,
    );
    ok(move);
    for (const name of ["build-3", "build-1", "build-2"])
      assert.ok(existsSync(path.join(sessions, "done", `P1-${name}`, ".git")));
    const stopped = shell(`${fill(settings)}\n${fill(stop)}`);
    assert.equal(stopped.status, 2);
    assert.match(stopped.stderr, /holds no first-change-build\.json, so this kit did not make it/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
