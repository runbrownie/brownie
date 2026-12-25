# syntax=docker/dockerfile:1
# ghcr.io/usebrownie/brownie/base — see images/base/README.md and
# docs/superpowers/specs/2026-11-18-s2-base-image-design.md
# The build context is the repo root, limited to what Dockerfile.dockerignore lets in.

ARG UV_VERSION=0.13.7
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

FROM public.ecr.aws/docker/library/ubuntu:24.04 AS tools

ARG DEBIAN_FRONTEND=noninteractive
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Agent-writable folders live only in the agent's home, /home/agent, which the factory mounts as the agent's home volume.
# Everything else the image ships is root-owned and read-only. The image's defaults (Node, Python, pnpm) are mise
# system installs under /usr/local/share/mise; a repo that pins another version gets it installed into the home.
ENV PATH=/opt/brownie/bin:/home/agent/.local/share/mise/shims:/usr/local/share/mise/shims:/home/agent/.local/bin:/home/agent/.local/npm/bin:/home/agent/.local/share/pnpm:/home/agent/.local/cargo/bin:/home/agent/.local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    MISE_DATA_DIR=/home/agent/.local/share/mise MISE_CACHE_DIR=/home/agent/.cache/mise \
    MISE_STATE_DIR=/home/agent/.local/state/mise MISE_YES=1 \
    UV_CACHE_DIR=/home/agent/.cache/uv UV_TOOL_DIR=/home/agent/.local/share/uv/tools \
    UV_TOOL_BIN_DIR=/home/agent/.local/bin UV_PYTHON_INSTALL_DIR=/home/agent/.local/share/uv/python UV_LINK_MODE=copy \
    PIP_CACHE_DIR=/home/agent/.cache/pip POETRY_CACHE_DIR=/home/agent/.cache/poetry \
    npm_config_cache=/home/agent/.cache/npm npm_config_prefix=/home/agent/.local/npm \
    PNPM_HOME=/home/agent/.local/share/pnpm \
    COREPACK_HOME=/home/agent/.cache/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CARGO_HOME=/home/agent/.local/cargo RUSTUP_HOME=/home/agent/.local/rustup GOPATH=/home/agent/.local/go \
    DISABLE_AUTOUPDATER=1 LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

# 2. apt packages, locale, timezone
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev libffi-dev libyaml-dev zlib1g-dev \
      ca-certificates curl wget git ripgrep fd-find jq unzip zip less vim htop \
      openssh-client gnupg tmux locales tzdata sudo tini xz-utils \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && locale-gen en_US.UTF-8 \
 && ln -sf /usr/share/zoneinfo/Etc/UTC /etc/localtime && echo Etc/UTC > /etc/timezone \
 && rm -rf /var/lib/apt/lists/*

# 3. gh from GitHub's official apt repository
RUN install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# 3b. Docker Engine from Docker's apt repository (signed key), pinned by apt version
ARG DOCKER_VERSION
RUN <<'EOF'
set -euo pipefail
if [ -z "${DOCKER_VERSION:-}" ]; then
  echo "build-arg DOCKER_VERSION is required (see images/base/docker-version)" >&2
  exit 1
fi
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y --no-install-recommends "docker-ce=${DOCKER_VERSION}" "docker-ce-cli=${DOCKER_VERSION}" \
  containerd.io docker-buildx-plugin docker-compose-plugin iptables
getent group docker >/dev/null || groupadd --system docker
rm -rf /var/lib/apt/lists/*
EOF

# 4. yq (mikefarah), checksum-verified
ARG YQ_VERSION=v4.54.3
RUN <<'EOF'
set -euo pipefail
arch="$(dpkg --print-architecture)"
base="https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}"
tmp="$(mktemp -d)"
cd "$tmp"
curl -fsSL "$base/yq_linux_${arch}" -o "yq_linux_${arch}"
curl -fsSL "$base/checksums" -o checksums
curl -fsSL "$base/checksums_hashes_order" -o checksums_hashes_order
# checksums lines are "<file> <hash1> <hash2> ..."; the hash order is listed one per line.
idx="$(grep -nx 'SHA-256' checksums_hashes_order | cut -d: -f1)"
want="$(awk -v f="yq_linux_${arch}" -v n="$((idx + 1))" '$1 == f { print $n }' checksums)"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "no SHA-256 for yq_linux_${arch}" >&2; exit 1; }
echo "${want}  yq_linux_${arch}" | sha256sum -c -
install -m 0755 "yq_linux_${arch}" /usr/local/bin/yq
cd /
rm -rf "$tmp"
EOF

# 5. agent user (1000:1000), first after root in passwd/group (spec §5.3), passwordless sudo
RUN <<'EOF'
set -euo pipefail
userdel --remove ubuntu
if getent group ubuntu >/dev/null; then groupdel ubuntu; fi
groupadd --gid 1000 agent
useradd --uid 1000 --gid 1000 --create-home --home-dir /home/agent --shell /bin/bash agent
usermod -aG docker agent
for f in /etc/passwd /etc/group; do
  line="$(grep '^agent:' "$f")"
  { grep '^root:' "$f"; echo "$line"; grep -v -e '^root:' -e '^agent:' "$f"; } > "$f.new"
  cat "$f.new" > "$f"   # keep the original file's mode and owner
  rm "$f.new"
done
[ "$(sed -n 2p /etc/passwd | cut -d: -f1)" = agent ]
echo 'agent ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/agent
chmod 0440 /etc/sudoers.d/agent
visudo -cf /etc/sudoers.d/agent
install -d -m 0755 /opt/brownie/bin /run/brownie
EOF

# 6. mise, checksum-verified against the committed mise.sha256
ARG MISE_VERSION=2026.12.5
COPY images/base/mise.sha256 /tmp/
RUN <<'EOF'
set -euo pipefail
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
want="$(awk -v a="$(uname -m)" '$2 == a { print $1 }' /tmp/mise.sha256)"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "no sha256 for $(uname -m) in mise.sha256" >&2; exit 1; }
tmp="$(mktemp -d)"
curl -fsSL "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-${arch}" -o "$tmp/mise"
echo "${want}  $tmp/mise" | sha256sum -c -
install -m 0755 "$tmp/mise" /usr/local/bin/mise
rm -rf "$tmp" /tmp/mise.sha256
[ "$(MISE_CACHE_DIR=/tmp/mise-cache MISE_STATE_DIR=/tmp/mise-state mise --version | cut -d' ' -f1)" = "$MISE_VERSION" ]
rm -rf /tmp/mise-cache /tmp/mise-state
EOF

# 7. The image's default tools: mise system installs (root-owned, under /usr/local/share/mise), selected by the system
# config with exact versions, so a shim outside a pinned repo runs them without a download. Node 24 and Python 3.12
# take the latest patch at build time; pnpm is pinned. Repos pick other versions with mise.toml, .tool-versions,
# .nvmrc, .node-version or .python-version, installed on first use into the agent's home (MISE_DATA_DIR).
COPY --from=uv /uv /uvx /usr/local/bin/
ARG PNPM_VERSION=12.19.0
RUN --mount=type=secret,id=github_token,env=GITHUB_TOKEN <<'EOF'
set -euo pipefail
export MISE_DATA_DIR=/usr/local/share/mise MISE_CACHE_DIR=/tmp/mise-cache MISE_STATE_DIR=/tmp/mise-state
export PATH="/usr/local/share/mise/shims:$PATH"
install -d -m 0755 /etc/mise
mise install --system node@24 python@3.12 "pnpm@${PNPM_VERSION}"
node="$(mise latest --installed node@24)"
python="$(mise latest --installed python@3.12)"
[[ "$node" =~ ^24\.[0-9]+\.[0-9]+$ ]] || { echo "unexpected node version '$node'" >&2; exit 1; }
[[ "$python" =~ ^3\.12\.[0-9]+$ ]] || { echo "unexpected python version '$python'" >&2; exit 1; }
cat > /etc/mise/config.toml <<TOML
# The image's default tools (brownie base). A repo's own version files take precedence.
[tools]
node = "${node}"
python = "${python}"
pnpm = "${PNPM_VERSION}"

[settings]
# The agent runs a repo's code anyway; mise must not stop at a trust prompt for its mise.toml.
trusted_config_paths = ["/"]
idiomatic_version_file_enable_tools = ["node", "python"]
TOML
mise reshim
# poetry, as a root-owned uv tool on the default Python
UV_TOOL_DIR=/usr/local/share/uv/tools UV_TOOL_BIN_DIR=/usr/local/bin UV_CACHE_DIR=/tmp/uv-cache \
  uv tool install --python "$(mise where python)/bin/python3" poetry
rm -f /usr/local/share/uv/tools/.lock # uv leaves its lock world-writable
node -v; python3 -V; pnpm -v; poetry --version
rm -rf /tmp/mise-cache /tmp/mise-state /tmp/uv-cache /root/.cache /root/.npm
EOF

# 8. The bwn CLI, built on the image's own Node and pnpm. Only bwn.js leaves this stage.
FROM tools AS cli
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/cli/package.json apps/cli/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,target=/pnpm-store \
    pnpm install --frozen-lockfile --filter "@brownie/cli..." --store-dir /pnpm-store
COPY tsconfig.base.json ./
COPY apps/cli apps/cli
COPY packages/shared packages/shared
RUN pnpm --filter @brownie/cli build

FROM tools AS base

# 9. Claude Code: exact pinned binary, verified against the release manifest's sha256
ARG CLAUDE_CODE_VERSION
RUN <<'EOF'
set -euo pipefail
if [[ ! "${CLAUDE_CODE_VERSION:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "build-arg CLAUDE_CODE_VERSION is required (e.g. 2.1.356), got '${CLAUDE_CODE_VERSION:-}'" >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64) platform=linux-x64 ;;
  aarch64) platform=linux-arm64 ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
base="https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}"
checksum="$(curl -fsSL "$base/manifest.json" | jq -r --arg p "$platform" '.platforms[$p].checksum // empty')"
if [[ ! "$checksum" =~ ^[0-9a-f]{64}$ ]]; then
  echo "no valid checksum for $platform in $base/manifest.json" >&2
  exit 1
fi
tmp="$(mktemp -d)"
curl -fsSL "$base/$platform/claude" -o "$tmp/claude"
echo "${checksum}  $tmp/claude" | sha256sum -c -
install -m 0755 "$tmp/claude" /usr/local/bin/claude
rm -rf "$tmp"
EOF

# 10. Codex: pinned release tarball, verified against the committed codex.sha256
ARG CODEX_VERSION
COPY images/base/codex.sha256 images/base/codex-code-mode-host.sha256 /tmp/
RUN <<'EOF'
set -euo pipefail
if [[ ! "${CODEX_VERSION:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "build-arg CODEX_VERSION is required (e.g. 0.179.0), got '${CODEX_VERSION:-}'" >&2
  exit 1
fi
arch="$(uname -m)"
case "$arch" in
  x86_64|aarch64) triple="${arch}-unknown-linux-musl" ;;
  *) echo "unsupported arch $arch" >&2; exit 1 ;;
esac
tmp="$(mktemp -d)"
cd "$tmp"
curl -fsSL "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-${triple}.tar.gz" -o "codex-${triple}.tar.gz"
want="$(awk -v a="$arch" '$2 == a { print $1 }' /tmp/codex.sha256)"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "no sha256 for $arch in codex.sha256" >&2; exit 1; }
echo "${want}  codex-${triple}.tar.gz" | sha256sum -c -
tar -xzf "codex-${triple}.tar.gz"
install -m 0755 "codex-${triple}" /usr/local/bin/codex
# Codex runs every tool (shell, apply_patch, MCP) through its code-mode host, looked up next to its own binary:
# without it, code mode fails closed and the agent can only talk.
curl -fsSL "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-code-mode-host-${triple}.tar.gz" -o "codex-code-mode-host-${triple}.tar.gz"
want="$(awk -v a="$arch" '$2 == a { print $1 }' /tmp/codex-code-mode-host.sha256)"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "no code-mode host sha256 for $arch in codex-code-mode-host.sha256" >&2; exit 1; }
echo "${want}  codex-code-mode-host-${triple}.tar.gz" | sha256sum -c -
tar -xzf "codex-code-mode-host-${triple}.tar.gz"
install -m 0755 "codex-code-mode-host-${triple}" /usr/local/bin/codex-code-mode-host
cd /
rm -rf "$tmp" /tmp/codex.sha256 /tmp/codex-code-mode-host.sha256
EOF

# 10a. Antigravity CLI (agy): Google's pinned release tarball, verified against the committed agy.sha256. Google's
# folder is <version>-<build>, so the build id is pinned too (agy-build). Root-owned, absolute paths and the system
# PATH only: nothing from the agent's PATH runs here.
ARG AGY_VERSION
ARG AGY_BUILD
COPY images/base/agy.sha256 /tmp/
RUN <<'EOF'
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
if [[ ! "${AGY_VERSION:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "build-arg AGY_VERSION is required (see images/base/agy-version), got '${AGY_VERSION:-}'" >&2
  exit 1
fi
if [[ ! "${AGY_BUILD:-}" =~ ^[0-9]+$ ]]; then
  echo "build-arg AGY_BUILD is required (see images/base/agy-build), got '${AGY_BUILD:-}'" >&2
  exit 1
fi
arch="$(/usr/bin/uname -m)"
case "$arch" in
  x86_64) platform=linux-x64; url_path=linux-x64/cli_linux_x64.tar.gz ;;
  aarch64) platform=linux-arm64; url_path=linux-arm/cli_linux_arm64.tar.gz ;;
  *) echo "unsupported arch $arch" >&2; exit 1 ;;
esac
want="$(/usr/bin/awk -v p="$platform" '$2 == p { print $1 }' /tmp/agy.sha256)"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "no sha256 for $platform in agy.sha256" >&2; exit 1; }
tmp="$(/usr/bin/mktemp -d)"
cd "$tmp"
/usr/bin/curl -fsSL "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_VERSION}-${AGY_BUILD}/${url_path}" -o agy.tar.gz
echo "${want}  agy.tar.gz" | /usr/bin/sha256sum -c -
/usr/bin/install -d -m 0755 x
/usr/bin/tar -xzf agy.tar.gz -C x
# The tarball holds one binary, `antigravity`, at its root.
/usr/bin/test -x x/antigravity || { echo "agy tarball for $platform has no executable 'antigravity' at its root" >&2; exit 1; }
/usr/bin/install -m 0755 x/antigravity /usr/local/bin/agy
cd /
/usr/bin/rm -rf "$tmp" /tmp/agy.sha256
EOF
# agy must never replace its pinned, root-owned binary.
ENV AGY_CLI_DISABLE_AUTO_UPDATE=1

# 11. agent-browser: exact pinned npm package (npm's registry integrity covers it). Part of the base
# so that every image has the CLI; it drives the factory's browser container (AGENT_BROWSER_CDP).
ARG AGENT_BROWSER_VERSION
RUN <<'EOF2'
set -euo pipefail
export MISE_DATA_DIR=/usr/local/share/mise MISE_CACHE_DIR=/tmp/mise-cache MISE_STATE_DIR=/tmp/mise-state
if [[ ! "${AGENT_BROWSER_VERSION:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "build-arg AGENT_BROWSER_VERSION is required (see images/base/agent-browser-version), got '${AGENT_BROWSER_VERSION:-}'" >&2
  exit 1
fi
# --ignore-scripts: agent-browser's postinstall falls back to an unverified GitHub download when
# its platform package is missing. The native binary must come from the platform package instead;
# the launcher links it on the first run.
npm i -g --prefix /usr/local --cache /tmp/npm-cache --ignore-scripts "agent-browser@${AGENT_BROWSER_VERSION}"
root=/usr/local/lib/node_modules
case "$(uname -m)" in
  x86_64) pkg=cli-linux-x64-gnu ;;
  aarch64) pkg=cli-linux-arm64-gnu ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
test -x "$root/agent-browser/node_modules/@agent-browser/$pkg/bin/agent-browser" \
  || { echo "agent-browser platform package @agent-browser/$pkg is missing" >&2; exit 1; }
[ "$(agent-browser --version)" = "agent-browser ${AGENT_BROWSER_VERSION}" ]
rm -rf /tmp/npm-cache /root/.npm /root/.cache
EOF2

# The downloads volume's mount point (spec §8.1): a new volume takes its owner from the image's folder.
RUN install -d -o 1000 -g 1000 -m 0755 /home/agent/downloads

# The build must leave nothing root-owned in the agent's home: the home volume is created from it, and the agent must
# own all of it.
RUN [ -z "$(find /home/agent \( ! -uid 1000 -o ! -gid 1000 \) -print -quit)" ] \
 || { find /home/agent \( ! -uid 1000 -o ! -gid 1000 \) -ls >&2; exit 1; }

# 12. Brownie's own files, last: they change the most, and a change here leaves the large layers above cached.
# The entrypoint, and the docker stand-in (shadows /usr/bin/docker on PATH; see docker-standin.sh)
COPY --chmod=0755 images/base/entrypoint.sh /usr/local/bin/brownie-entrypoint
COPY --chmod=0755 images/base/docker-standin.sh /opt/brownie/bin/docker

# git's credential helper: bwn asks the agent listener for the token the agent's `git:` map names for the host.
# Written by root at build time with the absolute path (never the agent's PATH).
RUN printf '[credential]\n\thelper = !/usr/local/bin/bwn git-credential\n' > /etc/gitconfig && chmod 0644 /etc/gitconfig

# The bwn CLI, root-owned. The image tag pins its version: the server mounts no copy of its own.
COPY --from=cli --chmod=0755 /src/apps/cli/dist/bwn.js /usr/local/bin/bwn

# 13. metadata
LABEL org.opencontainers.image.source="https://github.com/usebrownie/brownie" \
      org.opencontainers.image.description="Brownie agent base image: Ubuntu 24.04, developer toolchain with mise, Docker Engine, Claude Code, Codex, Antigravity CLI (agy) and agent-browser" \
      org.opencontainers.image.licenses="Apache-2.0" \
      io.brownie.claude.version="${CLAUDE_CODE_VERSION}" \
      io.brownie.codex.version="${CODEX_VERSION}" \
      io.brownie.agy.version="${AGY_VERSION}" \
      io.brownie.agent-browser.version="${AGENT_BROWSER_VERSION}" \
      io.brownie.docker-engine="${DOCKER_VERSION}" \
      io.brownie.mise.version="${MISE_VERSION}"

# tini signals the whole process group on stop (dockerd, started by the entrypoint, shares the agent process's group), so dockerd gets SIGTERM too.
ENV TINI_KILL_PROCESS_GROUP=1

# The agent from the first process, with no entrypoint work (spec §8.2). Docker inside starts as root through
# /usr/local/bin/brownie-entrypoint instead (the server sets it with BROWNIE_DOCKER_INSIDE=1, spec §8.3).
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/bin/sleep", "infinity"]

