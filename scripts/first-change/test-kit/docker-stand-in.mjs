import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DOWN =
  "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const fail = (stderr) => ({ status: 1, stdout: "", stderr });
const environment = (container) => `environment ${container.Config.Env.join(" ")}`;

// As Docker does: a full id first, then a name.
function findContainer(state, idOrName) {
  return (
    state.containers.find((container) => container.Id === idOrName) ??
    state.containers.find((container) => container.Name === `/${idOrName}`)
  );
}

function create(state, args, env) {
  state.made = (state.made ?? 0) + 1;
  const id = (salt) => createHash("sha256").update(`${state.made} ${salt}`).digest("hex");
  const container = {
    Id: id("container"),
    Name: `/stand-in-${state.made}`,
    Config: { Image: args.at(-1), Labels: {}, Env: [] },
    HostConfig: { PortBindings: {} },
    // The image declares its data folder a volume, so Docker gives each container an anonymous one.
    Mounts: [{ Type: "volume", Name: id("volume"), Destination: "/var/lib/postgresql" }],
    State: { Running: false },
  };
  for (let index = 0; index < args.length - 1; index += 1) {
    const [flag, value] = [args[index], args[index + 1]];
    if (flag === "--name") container.Name = `/${value}`;
    if (flag === "--label") {
      const at = value.indexOf("=");
      container.Config.Labels[value.slice(0, at)] = value.slice(at + 1);
    }
    if (flag === "-e")
      container.Config.Env.push(value.includes("=") ? value : `${value}=${env[value]}`);
    if (flag === "-p") {
      const [host, port, inside] = value.split(":");
      container.HostConfig.PortBindings[`${inside}/tcp`] = [{ HostIp: host, HostPort: port }];
    }
  }
  if (state.containers.some((other) => other.Name === container.Name))
    return {
      status: 125,
      stdout: "",
      stderr: `Conflict. The container name "${container.Name}" is already in use.`,
    };
  state.containers.push(container);
  state.volumes.push({ Name: container.Mounts[0].Name, Labels: {} });
  return ok(`${container.Id}\n`);
}

function remove(state, container, flags) {
  if (state.failRemove) return fail(`removal failed; ${environment(container)}`);
  if (container.State.Running && !flags.includes("--force"))
    return fail("cannot remove a running container: stop it first, or force the removal");
  state.containers = state.containers.filter((entry) => entry !== container);
  if (flags.includes("--volumes")) {
    const anonymous = container.Mounts.map((mount) => mount.Name);
    state.volumes = state.volumes.filter((volume) => !anonymous.includes(volume.Name));
  }
  return ok(`${container.Id}\n`);
}

export function docker(state, args, env = {}) {
  state.volumes ??= [];
  state.calls.push(args);
  if (state.answering === false) return fail(DOWN);
  const [command, ...rest] = args;
  if (command === "create") return create(state, rest, env);
  if (command === "pull") return ok();
  if (command === "ps") {
    const filter = rest[rest.indexOf("--filter") + 1].slice("label=".length);
    const at = filter.indexOf("=");
    const [key, value] = [filter.slice(0, at), filter.slice(at + 1)];
    return ok(
      state.containers
        .filter((container) => container.Config.Labels[key] === value)
        .map((container) => `${container.Id}\n`)
        .join(""),
    );
  }
  const name = command === "exec" ? rest[0] : rest.at(-1);
  const target = findContainer(state, name);
  if (!target) return fail(`Error response from daemon: No such container: ${name}`);
  if (command === "container" && rest[0] === "inspect") return ok(JSON.stringify([target]));
  if (command === "exec") {
    if (!target.State.Running) return fail("container is not running");
    return ok(rest.includes("psql") ? `${state.spaceId ?? ""}\n` : "");
  }
  if (command === "start") {
    if (state.failStart)
      return {
        status: 1,
        stdout: "",
        stderr: `driver failed programming external connectivity; ${environment(target)}`,
      };
    target.State.Running = true;
    return ok(`${name}\n`);
  }
  if (command === "rm") return remove(state, target, rest.slice(0, -1));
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
