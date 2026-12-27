# Brownie base image

`ghcr.io/runbrownie/brownie/base` — Ubuntu 24.04 with a full developer toolchain, Claude Code, Codex and the Antigravity CLI (`agy`), for linux/amd64 and linux/arm64. It holds the `bwn` CLI (a root-owned copy in `/usr/local/bin`; the image tag pins its version, and the factory mounts no copy of its own), and reaches its MCP server over HTTP. Upgrading Claude Code, Codex or agy means rebuilding the image.

## Contents

- **System:** build-essential, pkg-config, libssl-dev, libffi-dev, libyaml-dev, zlib1g-dev, curl, wget, git, gh, ripgrep, fd, jq, yq (mikefarah), unzip, zip, less, vim, htop, openssh-client, gnupg, tmux, sudo, tini; `en_US.UTF-8`; UTC (set `TZ` to change). The shell is bash
- **mise:** `/usr/local/bin/mise`, pinned and verified against `mise.sha256`. It manages every versioned tool; see [Tools and mise](#tools-and-mise)
- **Default tools:** Node 24 with pnpm, and Python 3.12 with uv and poetry. Node, Python and pnpm are mise system installs under `/usr/local/share/mise`, selected by `/etc/mise/config.toml`; they run offline
- **Claude Code:** `/usr/local/bin/claude`, auto-updater disabled. The version is the `io.brownie.claude.version` label
- **Codex:** `/usr/local/bin/codex` and its code-mode host `/usr/local/bin/codex-code-mode-host` (Codex runs every tool through it), pinned release tarballs verified against `codex.sha256` and `codex-code-mode-host.sha256`. The version is the `io.brownie.codex.version` label
- **Antigravity CLI:** `/usr/local/bin/agy`, root-owned, Google's pinned release tarball verified against `agy.sha256`; self-update is off (`AGY_CLI_DISABLE_AUTO_UPDATE=1`). The version is the `io.brownie.agy.version` label
- **User:** non-root `agent`, `1000:1000` (bash), the image's `USER`. Everything the image ships outside `/home/agent` is root-owned and read-only; the agent writes only its home and its mounts. `agent` has passwordless `sudo`, but the factory runs containers with `no-new-privileges`, so it doesn't work there

## Tools and mise

Everything the agent installs lives in its home, `/home/agent`. The factory mounts a per-agent Docker volume there (the home volume), created from the image's `/home/agent` on first start, which survives restarts, recreates and image upgrades until the agent is terminated or moved. It holds:

- mise's installs, shims, cache and state (`MISE_DATA_DIR`, `MISE_CACHE_DIR`, `MISE_STATE_DIR`, under `~/.local` and `~/.cache`);
- the uv, pip, poetry and npm caches, and the pnpm store (`$PNPM_HOME/store`);
- global installs: `npm i -g` (`npm_config_prefix`), `uv tool install` (`UV_TOOL_DIR`, `UV_TOOL_BIN_DIR`), `pnpm add -g` (`PNPM_HOME`), `cargo install` (`CARGO_HOME`), `go install` (`GOPATH`), plus `RUSTUP_HOME` and `COREPACK_HOME`. Their `bin` folders are on `PATH`.

uv copies instead of hardlinking (`UV_LINK_MODE=copy`): its cache and the projects may be on different mounts.

mise's shims come first on the agent's `PATH`, with auto-install on. A repo's `mise.toml`, `.tool-versions`, `.nvmrc`, `.node-version` or `.python-version` picks the version of a tool that has a shim (the image's defaults, or anything installed before) on first use, and mise installs it into the home; outside a pinned repo the image's defaults run. A tool the image doesn't have yet (Go, Rust…) has no shim until it is installed: `mise use <tool>@<version>` adds it, and `mise install` installs everything a repo's config asks for. Every mise config is trusted (`trusted_config_paths = ["/"]`): the agent runs the repo's code anyway.

The folders on `PATH` that the agent can write (the shims and bin folders in its home) are never used by root: the Docker-inside entrypoint and every root exec of the factory use a system-only `PATH` and absolute paths, and the smoke test checks that root never runs a command from those folders.


## Runtime contract

> **End a user image with `USER 1000:1000`** (the factory also sets the user explicitly on plain agent containers). There is no uid remap: the agent is `1000:1000` from the first process.

| Item             | Contract                                                                                                                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User             | `1000:1000` (`agent`) from the first process. No entrypoint work, no remap                                                                                                                                                              |
| PID 1            | `tini`                                                                                                                                                                                                                                  |
| Default command  | `/usr/bin/sleep infinity` (keeps the container alive for `docker exec`)                                                                                                                                                                 |
| Hardening        | No capabilities, `no-new-privileges` (so `sudo` doesn't work) and a read-only root. Writable: the home volume, `/tmp` (a tmpfs that allows exec) and `/home/agent/downloads`                                                          |
| Docker inside    | Under Sysbox the factory starts the container as root with `BROWNIE_DOCKER_INSIDE=1` and the entrypoint `/usr/local/bin/brownie-entrypoint`: it starts `dockerd`, gives its socket to group 1000 (or writes `/run/brownie/docker-failed` when dockerd didn't start), then drops to `1000:1000` with `setpriv`. The root is writable and `no-new-privileges` is kept |
| Running commands | `docker exec -u 1000:1000 -w <dir> <container> <cmd>`                                                                                                                                                                                   |

Interactive use:

```
docker run --rm -it ghcr.io/runbrownie/brownie/base:main bash
```

## Extending

Build custom images `FROM ghcr.io/runbrownie/brownie/base:<version>` (the version of the factory that runs them) and rebuild them after each factory upgrade. The image's `USER` is `1000:1000`: switch to `USER root` for `apt-get`, and end with `USER 1000:1000`.

```dockerfile
FROM ghcr.io/runbrownie/brownie/base:<version>
USER root
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client \
 && rm -rf /var/lib/apt/lists/*
USER 1000:1000
```

The image's environment points every tool's installs and caches at the agent's home. Its home volume is created from the image's `/home/agent`, so a root `RUN` step that leaves files there gives every agent root-owned files it can't write. Install system-wide instead, and keep caches out of the image:

```dockerfile
FROM ghcr.io/runbrownie/brownie/base:<version>
USER root
# A mise tool for every agent: a system install, then select it in the system config.
RUN export MISE_DATA_DIR=/usr/local/share/mise MISE_CACHE_DIR=/tmp/mise-cache MISE_STATE_DIR=/tmp/mise-state \
 && mise install --system go@1.25 && mise reshim \
 && mkdir -p /etc/mise/conf.d \
 && printf '[tools]\ngo = "%s"\n' "$(mise latest --installed go@1.25)" > /etc/mise/conf.d/go.toml \
 && rm -rf /tmp/mise-cache /tmp/mise-state
# A global npm CLI and a uv tool, root-owned under /usr/local.
RUN npm i -g --prefix /usr/local --cache /tmp/npm-cache some-cli && rm -rf /tmp/npm-cache
RUN UV_TOOL_DIR=/usr/local/share/uv/tools UV_TOOL_BIN_DIR=/usr/local/bin UV_CACHE_DIR=/tmp/uv-cache \
      uv tool install ruff && rm -rf /tmp/uv-cache
USER 1000:1000
```

mise reads every `/etc/mise/conf.d/*.toml` after `/etc/mise/config.toml`. A Playwright browser goes to a root-owned folder:

```dockerfile
FROM ghcr.io/runbrownie/brownie/base:<version>
USER root
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN npm_config_cache=/tmp/npm-cache npx -y playwright install --with-deps chromium && rm -rf /tmp/npm-cache
USER 1000:1000
```

A root `RUN` step that runs `node`, `npm`, `python` or `pnpm` goes through mise's shims, and mise keeps its own state in the home. End the root steps by handing the home back to the agent:

```dockerfile
RUN chown -R 1000:1000 /home/agent
USER 1000:1000
```

Check with `docker run --rm <image> find /home/agent ! -uid 1000`, which should print nothing.

## agent-browser

Every base image has the `agent-browser` CLI, pinned by `agent-browser-version`. It has no browser of its own: an agent with the Browser setting on drives the factory's browser container (`ghcr.io/runbrownie/brownie/browser`, see [Built-in browser](https://runbrownie.com/self-hosting/browser/)) through `AGENT_BROWSER_CDP`. The old `base:browser` image (the base plus a Playwright Chromium) is gone.

## Tags

- `0.0.N`: release `v0.0.N`, published by the Release workflow (an unchanged image is the previous release retagged); a factory built at that tag runs it by default
- `main`: the newest build of `main` that passed the smoke tests on both arches (also rebuilt weekly)

There is no `latest`.

Every tag is a manifest list for linux/amd64 and linux/arm64. Pin a digest for full reproducibility.

## Development

```
v=$(curl -fsSL https://downloads.claude.ai/claude-code-releases/latest)
docker build -t brownie-base:test -f images/base/Dockerfile --build-arg CLAUDE_CODE_VERSION=$v --build-arg DOCKER_VERSION=$(cat images/base/docker-version) --build-arg CODEX_VERSION=$(cat images/base/codex-version) --build-arg AGY_VERSION=$(cat images/base/agy-version) --build-arg AGY_BUILD=$(cat images/base/agy-build) --build-arg AGENT_BROWSER_VERSION=$(cat images/base/agent-browser-version) .
images/base/test/smoke.sh brownie-base:test $v   # on macOS add SMOKE_SKIP_OWNERSHIP=1
```

Run it from the repo root, which is the build context (`Dockerfile.dockerignore` lets in only what the image needs). The `cli` stage builds `bwn` on the image's own Node and pnpm. Claude Code, Codex, agy and agent-browser come before it in the image, so a CLI change rebuilds only the last small layers.

The contract checks need GNU coreutils `timeout` on PATH (on macOS: `brew install coreutils`; `gtimeout` alone is not enough unless aliased).

Hand-pinned versions (`YQ_VERSION`, `UV_VERSION`, `MISE_VERSION` with `mise.sha256`, `PNPM_VERSION`) are `ARG`s in the Dockerfile. When bumping, pick a release at least 7 days old; `mise.sha256` holds the `SHASUMS256.txt` lines of the two Linux binaries. Node 24 and Python 3.12 take the newest patch release at build time.

Bumping agy takes three files: `agy-version` (what `agy --version` prints), `agy-build` (Google's build id: the download folder is `<version>-<build>`) and both lines of `agy.sha256`. The tarballs are `https://storage.googleapis.com/antigravity-public/antigravity-cli/<version>-<build>/linux-x64/cli_linux_x64.tar.gz` and `…/linux-arm/cli_linux_arm64.tar.gz`; download both into a scratch folder and put their `sha256sum` in `agy.sha256`, keyed `linux-x64` and `linux-arm64`. Each holds one binary, `antigravity`, at its root, installed as `/usr/local/bin/agy`.

The build reads an optional `github_token` secret (mise lists GitHub releases while it installs the default tools): add `--secret id=github_token,env=GITHUB_TOKEN` when the unauthenticated rate limit gets in the way.
