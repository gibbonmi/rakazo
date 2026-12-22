# Run Rakazo lint in Projects

Build this image on a trusted Linux checkout with Docker Engine and CLI 28 or later, Docker's containerd image store, Node 24 from the official distribution, its bundled npm and the pnpm version pinned in `package.json`. Use the same architecture as the Docker host. The image provides Biome for lint. It does not include the full dependency tree for tests or type checks.

The build reads the `Descriptor` digest from `docker image inspect`, which Docker added in [API 1.48](https://docs.docker.com/reference/api/engine/version-history/) and reports only with the containerd image store. New installs of Docker 29 use that store. An engine upgraded from an earlier version keeps its old store until you [turn on the containerd image store](https://docs.docker.com/engine/storage/containerd/). Changing stores hides existing images and containers until you switch back. If Docker does not report this digest, the build stops. It does not fall back to an unverified image.

## Prepare the host

From the repository root, install the locked dependencies and build the computer image. These steps can require network access. `pnpm sandbox:build` records the digest of the image it built in `.computer-image-digest`, which Git ignores.

```sh
pnpm install --frozen-lockfile
pnpm sandbox:build
```

## Build and verify offline

```sh
bash infra/sandboxes/workspace-checks/build.sh
REQUIRE_WORKSPACE_CHECK_DOCKER=1 pnpm exec vitest run packages/adapters/src/dev-workspace/workspace-checks.test.ts
```

The build uses the computer image with the recorded digest and copies the installed tools into a temporary build directory. It checks the Node, pnpm and Biome versions inside the image. The default tag is `rakazo/projects-checks:local`. Pass another tag as the first argument to leave an existing image untouched, and set `RAKAZO_WORKSPACE_CHECK_TEST_IMAGE` to that tag to test it.

The build stops if the digest is missing or invalid, or if `rakazo/computer:local` is now a different image. A Compose build or another checkout can replace that tag. To continue, run `pnpm sandbox:build` again in this checkout.

The tests require both local images. They run a clean candidate through pnpm and the saved npm command, introduce a lint error, and check that the report identifies the changed file. They also check container isolation and timeout cleanup.

## Enable checks

Set this variable on the API and worker, then restart both services.

```dotenv
RAKAZO_WORKSPACE_CHECK_IMAGE=rakazo/projects-checks:local
```

Choose **lint** in the plan and approve checks separately. The runner streams a snapshot into an offline container with a read-only root and no host mounts. The wrapper splits `biome check .` into batches of up to 800 files to fit the 512 MiB memory limit. It stops at the first failing batch. Fix those errors and rerun to check the remaining files. Other Biome commands run directly. Checks that exceed the time or memory limits need a separate build environment.

Run the full suite on the [exported patch](../../../docs/self-host-configuration.md#projects-for-local-git-repositories) before merging. Rebuild the image after a toolchain update.
