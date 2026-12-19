import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DOWN =
  "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const fail = (stderr) => ({ status: 1, stdout: "", stderr });

function findContainer(state, nameOrId) {
  return state.containers.find(
    (container) => container.Id === nameOrId || container.Name === `/${nameOrId}`,
  );
}

function labelsOf(args) {
  const labels = {};
  for (let index = 0; index < args.length - 1; index += 1)
    if (args[index] === "--label") {
      const at = args[index + 1].indexOf("=");
      labels[args[index + 1].slice(0, at)] = args[index + 1].slice(at + 1);
    }
  return labels;
}

function filterOf(args) {
  const filter = args[args.indexOf("--filter") + 1].slice("label=".length);
  const at = filter.indexOf("=");
  return [filter.slice(0, at), filter.slice(at + 1)];
}

function makeVolume(state, name, labels = {}) {
  const volume = { Name: name, Labels: labels, Driver: "local" };
  state.volumes.push(volume);
  return volume;
}

function run(state, args, env) {
  const container = {
    Id: createHash("sha256")
      .update(`${state.containers.length} ${args.join(" ")}`)
      .digest("hex"),
    Name: "",
    Config: { Image: args.at(-1), Labels: labelsOf(args), Env: [] },
    HostConfig: { PortBindings: {} },
    Mounts: [],
    State: { Running: false },
  };
  for (let index = 0; index < args.length - 1; index += 1) {
    const [flag, value] = [args[index], args[index + 1]];
    if (flag === "--name") container.Name = `/${value}`;
    if (flag === "-e")
      container.Config.Env.push(value.includes("=") ? value : `${value}=${env[value]}`);
    if (flag === "-p") {
      const [host, port, inside] = value.split(":");
      container.HostConfig.PortBindings[`${inside}/tcp`] = [{ HostIp: host, HostPort: port }];
    }
    if (flag === "--mount") {
      const fields = Object.fromEntries(value.split(",").map((pair) => pair.split("=")));
      // As Docker does, a volume that does not exist yet is made, with no label.
      if (!state.volumes.some((volume) => volume.Name === fields.source))
        makeVolume(state, fields.source);
      container.Mounts.push({ Type: fields.type, Name: fields.source, Destination: fields.target });
    }
  }
  if (findContainer(state, container.Name.slice(1)))
    return {
      status: 125,
      stdout: "",
      stderr: `Conflict. The container name "${container.Name}" is already in use.`,
    };
  state.containers.push(container);
  if (state.failRun === "after-create")
    return {
      status: 125,
      stdout: "",
      stderr: `driver failed programming external connectivity; environment ${container.Config.Env.join(" ")}`,
    };
  container.State.Running = true;
  return ok(`${container.Id}\n`);
}

function volume(state, [command, ...rest]) {
  const name = rest.at(-1);
  const found = state.volumes.find((entry) => entry.Name === name);
  if (command === "create") {
    if (!found) makeVolume(state, name, labelsOf(rest));
    return ok(`${name}\n`);
  }
  if (command === "inspect")
    return found
      ? ok(JSON.stringify([found]))
      : fail(`Error response from daemon: get ${name}: no such volume`);
  if (command === "ls") {
    const [key, value] = filterOf(rest);
    return ok(
      state.volumes
        .filter((entry) => entry.Labels[key] === value)
        .map((entry) => `${entry.Name}\n`)
        .join(""),
    );
  }
  if (command === "rm") {
    if (!found) return fail(`Error response from daemon: get ${name}: no such volume`);
    if (state.containers.some((container) => container.Mounts.some((mount) => mount.Name === name)))
      return fail(`Error response from daemon: remove ${name}: volume is in use`);
    state.volumes = state.volumes.filter((entry) => entry !== found);
    return ok(`${name}\n`);
  }
  return fail(`the stand-in does not know docker volume ${command}`);
}

export function docker(state, args, env = {}) {
  state.volumes ??= [];
  state.calls.push(args);
  if (state.answering === false) return fail(DOWN);
  const [command, ...rest] = args;
  if (command === "volume") return volume(state, rest);
  if (command === "run") return run(state, rest, env);
  if (command === "pull") return ok();
  if (command === "ps") {
    const [key, value] = filterOf(rest);
    return ok(
      state.containers
        .filter((container) => container.Config.Labels[key] === value)
        .map((container) => `${container.Id} ${container.Name.slice(1)}\n`)
        .join(""),
    );
  }
  const target = findContainer(state, rest.at(-1));
  const missing = fail(`Error response from daemon: No such container: ${rest.at(-1)}`);
  if (command === "container" && rest[0] === "inspect")
    return target ? ok(JSON.stringify([target])) : missing;
  if (command === "exec") {
    const container = findContainer(state, rest[0]);
    if (!container) return missing;
    if (!container.State.Running) return fail("container is not running");
    return ok(rest.includes("psql") ? `${state.spaceId ?? ""}\n` : "");
  }
  if (!target) return missing;
  if (command === "start" || command === "stop") {
    target.State.Running = command === "start";
    return ok(`${rest.at(-1)}\n`);
  }
  if (command === "rm") {
    if (target.State.Running) return fail("cannot remove a running container: stop it first");
    state.containers = state.containers.filter((container) => container !== target);
    return ok(`${rest.at(-1)}\n`);
  }
  return fail(`the stand-in does not know docker ${command}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [file, ...args] = process.argv.slice(2);
  const state = JSON.parse(readFileSync(file, "utf8"));
  const result = docker(state, args, process.env);
  writeFileSync(file, JSON.stringify(state));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.status);
}
