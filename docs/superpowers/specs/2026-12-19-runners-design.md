---
type: Spec
title: "Runners: where agents run, a shared drive for their files, and hardened containers"
description: "T-22. A runner interface (Connection × Isolation) for this machine (Host, Docker) and SSH machines (Docker, Host), with Kubernetes as a shape it fits. A new file model: a persistent home volume per agent and a required mindmount drive; the data folder and Projects removed; config in Postgres. Hardened Docker agents, the browser on the runner, Settings → Runners, the must-pass checks and the stack split."
tags: [spec, runners, ssh, docker, mindmount, drive, hardening, file-model, T-22]
---

# Runners (T-22)

Status: draft for review. Author: the T-22 tech lead. Source: the frozen brief (T-22, written by the CPO and confirmed by Or on 2026-12-19). This spec doesn't repeat the brief's decisions; it designs what the brief leaves open and says how the code changes. Prior specs it replaces or amends: S5 (supervisor and Docker), S4 (workspace), the docker-inside spec, the built-in browser spec, the profiles-and-kits spec and the workspace file browser spec.

Decisions are tagged with who made them: **Or** (the brief), **CPO** (product rulings, numbered as the CPO's clarifications), **P** (the owner-proxy answering as Or, with certainty 1 to 5), **TL** (mine). The decision log with the alternatives is in the decision issue.

## 1. Intent

Today every agent is `runtime: docker | local`. Its files live under the server's data folder (`BROWNIE_HOME`), and Docker bind-mounts those host folders into its container. Two things follow: the agent is tied to the server's machine, and a container's files are the host's files, which is the wrong boundary for a sandbox (**Or**).

This initiative replaces both with:

- **Runners:** where an agent runs. This machine (on the host, or in Docker) and SSH machines (in Docker, or on the host). Kubernetes later.
- **A new file model:** a persistent **home volume** per agent, which is its working directory and where clones, builds and tools live; and a required **drive** (mindmount), which holds the agent's own folder, its harness config and transcripts, shared skills, team files and its reports' folders. The data folder and Projects go away; settings move to Postgres.
- **Hardened Docker agents:** non-root from the first process, no capabilities, a read-only root, one network per agent, and egress that can't reach the LAN.

There is no runtime interface today. `"local" | "docker"` is compared in about 40 places across the server, shared and web packages. The core of this spec is that interface (§5).

## 2. Goals, non-goals, anti-goals

**Goals.**
- One runner interface that four runners implement (this machine Host and Docker, SSH Docker and Host), shaped so a Kubernetes runner fits without changing callers.
- Every agent file the server writes or reads goes through the drive API; the server shares no filesystem with any agent.
- A Docker agent is a hardened container with a home volume and a drive mount, on its own network.
- SSH runners with no inbound access to the server: the server reaches the runner, and the runner's agents reach the server back over the same connection.
- Settings → Runners, the runner field and moving an agent between runners.

**Non-goals (Or).** Kubernetes (designed for, not built); resource limits; high availability; failover between runners; backward compatibility or data migration; restoring team-file versions (CPO, clarification 7); running Brownie itself in a container (CPO, clarification 10).

**Docker on macOS: in T-22** (**Or**, CPO clarification 14). This machine (Docker) works on a macOS Docker host (Docker Desktop, Colima). There, Docker runs in a VM, and that VM boundary changes three things, all kept inside the Docker isolation:
1. **No LAN block.** The firewall would live in the VM, so the runner page always shows "LAN not blocked" with the Mac fix line "Agents here can reach your local network and this Mac. Docker on macOS can't block it; use a Linux machine for that." (§9.4).
2. **Agents reach Brownie over TCP.** Host unix sockets don't cross into the VM, so the relay forwards to `host.docker.internal:<port>` instead of the server's sockets (§9.2).
3. **The sidecar's share folder is a path inside the VM** (`/var/lib/docker/brownie-share/<sid6>/<ref>`, which the daemon creates there), as mindmount's sidecar doc describes (§7.5).

A VM-backed Docker host is detected by the server's own platform (`process.platform === "darwin"` for This machine (Docker)); SSH runners are Linux only (§13.3) (TL). Check 7 passed on a macOS CI runner with Colima (evidence on Colima). `host.docker.internal` reaches the Mac's loopback there. Docker Desktop itself is untested.

**Anti-goals: these make it a failure even if it works.**
- A sandboxed agent can reach another agent's network, the LAN, or the runner host's services (other than Brownie).
- A credential lands on the drive (except the ChatGPT sign-in, by design), in an agent's env (except the harness's own credential: the Claude credential, the Codex API key) (CPO clarification 9), or in a file a manager can read.
- An agent can change its own generated settings, ACLs, or anything that loosens its sandbox.
- Root commands inside agent containers resolved through the agent's `PATH`.
- Branchy dual paths: a `runtime` field kept "for now", a second file model, a kind check (`isolation === "docker"`) outside the runner implementations.

## 3. Constraints

- **mindmount v0.0.1-rc.1, pinned** (`ghcr.io/mindmount-ai/mindmount-server:0.0.1-rc.1`, `ghcr.io/mindmount-ai/mindmount:0.0.1-rc.1`; both confirmed on ghcr). What rc.1 can't do shapes the design:
  - no exec bits;
  - no symlink creation (server-made links only);
  - `flock`/`fcntl` hold only within one mount;
  - `O_EXCL` claims across mounts only for `*.lock` names by default;
  - an `O_APPEND` under 256 KiB re-sends the whole file;
  - names like `.cache`, `__pycache__` and `*.swp` are refused by default (configurable);
  - links resolve only inside the mount root;
  - server-side copy is single-file;
  - the mount never forgets inodes;
  - the write queue is in memory;
  - FUSE always mounts with `allow_other`.
- mindmount stores no users. **Brownie is its JWT issuer**, and every actor is a token Brownie mints.
- The host shares a machine with other workloads: no system packages, and anything that needs root is a documented operator step, never something Brownie does.
- Pre-release: no compatibility, no data migration (AGENTS.md). Schema migrations for new tables are fine.

## 4. Approaches

| Approach | Trade-off | Verdict |
|---|---|---|
| **Connection × Isolation, composed** (§5) | One shape covers the four runners from 2+2 implementations; Kubernetes adds one of each. Needs care that the interface carries only what today's four need. | **Chosen (P, 4).** |
| Four concrete drivers | Simple to read, but every workload rule has four owners. | Rejected (P). |
| A Brownie runner daemon on each machine | Robust remote ops, but software we install, version and upgrade on machines we don't own; the brief's flow is a key in `authorized_keys`. | Rejected (P, Or). |

For SSH, the server speaks SSH **in process with `ssh2`** (**P**, 4). The key is decrypted into memory only and never written to a file. The host key is pinned in the verifier callback. One multiplexed connection per runner carries the Docker API, exec channels, the reverse tunnel and the browser stream. On SSH Host, long-lived exec sessions (a mount, a harness process) past that connection's share of `MaxSessions` go on extra connections to the same host, with the same key and pinned host key, closed when idle (decision D86). The system `ssh` binary with ControlMaster was rejected: it needs key files on disk and fragile control sockets. The brief's `ssh … docker exec` describes the mechanism, not the tool (**P**).

## 5. The runner interface

### 5.1 Words

- **Runner:** a configured place agents run, a row in `runners` (§6). It is one Connection and one Isolation.
- **Connection:** how the server reaches the runner's machine: `this_machine` or `ssh` (later `kubernetes`).
- **Isolation:** how agents are kept apart there: `host` or `docker` (later `pods`).
- **Workload:** what a workspace owner runs in: on Docker its container, home volume, network and mount sidecar; on Host its home folder and mount process. A session runs as another process in its owner's workload, as today (B1, `WorkspaceHosts`); a spawned agent has its own workload on its spawner's runner.

### 5.2 Shape (TypeScript sketch; names may change in the plan, not the shape)

```ts
/** How the server reaches a runner's machine. One per runner, kept open while the server runs. */
interface RunnerConnection {
  readonly kind: "this_machine" | "ssh";
  /** Reachability, published as the runner's status; "unreachable" makes waking fail (§6.4). */
  readonly state: ConnectionState; onState(fn: (s: ConnectionState) => void): () => void;
  /** A process on the machine as the connection's user: a byte pipe (the harness `Transport`). */
  spawn(cmd: string[], o: { env: Record<string, string>; cwd: string }): Transport;
  /** A short command, collected (probes, checks, reap). Bounded by a timeout. */
  run(cmd: string[], o?: { stdin?: string; timeoutMs?: number }): Promise<RunResult>;
  /** The machine's Docker Engine API (dockerode), or undefined when it has none or the user can't reach it. */
  docker(): DockerClient | undefined;
  /** A TCP stream to an address as the machine sees it (browser CDP, §11). */
  connectTcp(host: string, port: number): Promise<Duplex>;
  /** Where the runner's agents reach the agent listener (§9): a socket path or address on that machine. */
  serverEndpoint(): ServerEndpoint;
  close(): Promise<void>;
}

/** What the Isolation can do, read by callers instead of kind checks. */
interface IsolationCapabilities {
  /** False for Host: the operator opt-in, the risk note, no bypass on this runner, spawn rules (§5.4). */
  sandboxed: boolean;
  image: boolean;          // an agent picks a container image
  dockerInside: boolean;   // Docker inside (Sysbox) can be on
  browser: boolean;        // the built-in browser can run for its agents
  /** The zone the harness's clock reads: containers run UTC, a host its own zone. */
  clock: "utc" | "host";
  /**
   * Whose home the workload uses: "owned" (a volume or folder Brownie made, deleted on terminate and move, so a move
   * confirms) or "user" (this machine's Host: the host user's own home, never deleted, no confirm) (designer A2).
   */
  home: "owned" | "user";
}

/** How agents are isolated on a Connection. Owns every workload operation. */
interface RunnerIsolation {
  readonly kind: "host" | "docker";
  readonly capabilities: IsolationCapabilities;
  /** Home, network, drive mount and container (or folder and mount process); idempotent; ready to exec. */
  ensure(w: WorkloadSpec, signal: AbortSignal): Promise<Workload>;
  /** The harness process in a ready workload (Docker: hijacked exec; Host: a spawned process). */
  transport(w: Workload, spec: AgentRuntimeSpec, args: string[]): Transport;
  /** The workload stops: every process in it ends, the mount detaches. The home is kept. */
  stop(owner: WorkloadRef): Promise<StopResult>;
  /** Terminate or move: stop, then delete what Brownie made for the workload (an owned home, Docker-inside data,
   *  browser profile, share folder, network); a "user" home is never touched. */
  remove(owner: WorkloadRef): Promise<void>;
  /** This server's workloads as the runner has them (boot and reconnect reconcile, §6.5). */
  list(): Promise<WorkloadInfo[]>;
  /** The harness binary's version on this runner (§12.3). */
  probeHarness(h: HarnessId, image?: string): Promise<ProbeResult>;
  /** The built-in browser for an agent of this runner (§11); present iff capabilities.browser. */
  readonly browser?: RunnerBrowser;
  /** The add/check list for the runner page (§13.3). */
  check(): Promise<RunnerCheck[]>;
}

interface Runner { readonly id: string; readonly name: string; readonly connection: RunnerConnection; readonly isolation: RunnerIsolation; }
```

- Each implementation declares the interface it implements (`class DockerIsolation implements RunnerIsolation`), never structural typing (**P**).
- The Isolation is built over its Connection: `new DockerIsolation(connection, …)` uses `connection.docker()`, `new HostIsolation(connection, …)` uses `connection.spawn/run`.
- `AgentRuntimeSpec.runtime` and `.docker` are deleted. The harness drivers take a `TransportFactory` the server binds per start (`(spec, args) => runner.isolation.transport(workload, spec, args)`), so the harness package knows nothing of runners.
- The interface has nothing only Kubernetes needs (**P**). §5.5 checks the fit.
- A `RunnerRegistry` owns the live runners: built at boot from `runners` rows, one Connection each, rebuilt when a row changes. `AgentRuntimes` asks it for an agent's runner by the runner of record: `agents.workload_runner_id`, where the workload actually lives, as against `agents.runner`, the configured one. They differ only during and after a move off an unreachable runner (TL).

### 5.3 What becomes of the ~40 sites

Every comparison of `"local"`/`"docker"` goes, with the old `runtime` field and its types (`RuntimeName`, `RuntimeOfRecord`, `procRuntime`), and no shim (**P**). By concern:

| Today | Sites (examples) | Becomes |
|---|---|---|
| Local is unsandboxed: the gate, the risk note, bypass refused, the CoS acknowledgement, badges, consent copy | `start.ts:275`, `profiles/validate.ts:163-165`, `chief-of-staff-service.ts:111`, `config-actions.ts:83`, web `local-risk.tsx`, `agent-tree.tsx:327`, `consent-note.ts` | `runner.isolation.capabilities.sandboxed`. The gate is per runner: Host runners exist only with the operator opt-in (§6.2). The web reads `sandboxed` from the runner in the agent's payload. |
| Spawn: "stricter runtime", "local child of a Docker spawner" | `spawning/inherit.ts:57-70`, `shared/spawn-check.ts` | A spawned agent always runs on its spawner's runner (**Or**); a profile's runner is ignored for spawns. The two runtime refusals go. |
| Image, tools row, Docker inside | `agent-service.ts:1324-1331`, `config-service.ts:202`, `agent-runtime.ts:3209, 3328, 6366-6373`, web `agent-details.tsx:841-873`, `docker-section-state.ts` | `capabilities.image`, `capabilities.dockerInside`. The tools row goes (tools live in the home, §8). |
| Lifecycle: journal reap vs container stop, `forceRemove`, boot reconcile | `runtimes.ts:109-153, 524-541`, `agent-runtime.ts:2855-2894, 4203-4228, 4399, 4538, 5229, 5738`, `reconcile.ts:114` | `isolation.ensure/stop/remove/list`. The local process journal moves into `HostIsolation`, and reaps over its Connection (SSH Host too). |
| Env: the host allowlist and host bin folder vs the image's env | `runtime-spec.ts:41-64` | `WorkloadSpec` carries the agent env; each Isolation adds its base env (Host: the allowlist and the `bwn` folder; Docker: the image's). |
| Listener, MCP and browser URLs | `start.ts:495-498, 547-555`, `config.ts:239` (`host.docker.internal`) | `connection.serverEndpoint()` plus the relay (§9). `BROWNIE_AGENT_URL` and `host.docker.internal` are deleted (**P**). |
| Cron zone | `agent-runtime.ts:577`, `runtimes.ts:713` | `capabilities.clock`. |
| Codex credential files placement | `codex/workspace.ts:153` | Gone: credentials never become files except the ChatGPT sign-in on the drive (§10). |
| Harness availability per runtime (`runtimes: ("docker"|"local")[]`) | `harnesses/types.ts:121`, `shared/harnesses/index.ts:49` | `probeHarness` per runner (§12.3). |
| Forms, types, fixtures | `forms/form-service.ts:101`, `db/schema/agents.ts:38`, web form state | `runner: string` (a runner name). |

### 5.4 The four runners

| | This machine, Host | This machine, Docker | SSH, Docker | SSH, Host |
|---|---|---|---|---|
| Connection | `this_machine`: `child_process`, the local Docker socket (`DOCKER_HOST` honoured), `net.connect` | same | `ssh2`: exec channels, dockerode over the SSH connection to the remote `docker.sock`, `forwardOut`, a reverse streamlocal tunnel | same |
| Workload | the host user's home; cwd = the agent's drive folder | a container (§8) with home volume, own network, mount sidecar | same as this machine, Docker | a home folder `~/.brownie/homes/<ref>` of the SSH user; cwd = the drive folder |
| Drive mount | `mindmount mount` child process at `~/.brownie/drive/<ref>` (fusermount3) | the sidecar (§7.5) | the sidecar | `mindmount mount` over an exec channel at `~/.brownie/drive/<ref>` |
| Sandboxed | no | yes | yes | no |
| Docker inside / Browser | no Docker inside / today's browser container (§11) | yes / yes | yes / yes | no / no (**Or**) |
| Opt-in | `BROWNIE_ALLOW_HOST_RUNNERS` (today's `BROWNIE_ALLOW_LOCAL_RUNTIME`, renamed) | Docker present | — | the same opt-in, the same risk note (**Or**) |
| Clock | host | utc | utc | host |
| Home | user (the host user's own) | owned (volume) | owned (volume) | owned (`~/.brownie/homes/<ref>`) |

A Host workload's processes run as the connection's user and see the whole machine, as local agents do today; "local agents see each other's folders" is accepted (**Or**).

### 5.5 Kubernetes: the fit check (not built)

| Interface member | Kubernetes would be |
|---|---|
| Connection | the kube API (in-cluster service account or a kubeconfig in the vault); `spawn` = pod exec (websocket); `connectTcp` = port-forward; `docker()` = undefined; `serverEndpoint()` = a Service in the namespace. |
| Isolation `ensure` | a Pod per workload: PVC home, a native sidecar for the mount (mindmount's Kubernetes doc), a NetworkPolicy instead of the firewall (§9.4). |
| `transport` | `kubectl exec`-style stream: the same `Transport` contract (pid file and comm check as the Docker transport does). |
| `stop`/`remove`/`list` | scale or delete the Pod / delete the PVC / list by label. |
| `browser` | a second Pod or sidecar on the same NetworkPolicy. |
| capabilities | `sandboxed: true`, `dockerInside: false` (until Sysbox on nodes), `clock: "utc"`. |

Nothing in the interface is Docker-shaped beyond what Docker implements, so no caller changes when a Kubernetes runner is added.

## 6. Runners: records, status, choosing and moving

### 6.1 Table `runners` (TL)

`id uuid`, `name text unique` (immutable after creation, **P**, 3), `connection 'this_machine'|'ssh'`, `isolation 'host'|'docker'`, `ssh_host`, `ssh_port`, `ssh_user`, `ssh_key_enc` (Ed25519 private key, vault, AAD the row id), `ssh_public_key`, `ssh_host_key` (pinned on first connect), `server_address jsonb` (`{mode: "tunnel"}` or `{mode: "typed", url}`), `created_at`. A setting `default_runner` (a name) joins the team settings row (CPO clarification 6).

### 6.2 This machine's runners appear by themselves (Or)

At boot the server upserts two rows with fixed names, `this-machine-docker` and `this-machine-host`. Each is **shown and usable** only when available:
- Docker: the daemon answers.
- Host: the operator set `BROWNIE_ALLOW_HOST_RUNNERS=true`.

They can't be deleted. The UI labels them "This machine (Docker)" and "This machine (Host)", capitalised everywhere, running text included, because they are names (CPO clarification 11). **Both rows are always listed** on the Runners page (designer A4). An unavailable one reads "Unavailable" with its reason and fix: "Host runners are turned off on this server." (set `BROWNIE_ALLOW_HOST_RUNNERS=true`) or "This machine has no Docker Engine." (CPO). The runner field leaves an unavailable runner out of its options unless the agent already names it. Agents keep naming an unavailable runner; their start fails with the runner's reason (§6.4). On macOS the Docker row is available, with the differences of §2.

### 6.3 Which runner an agent uses

- **The runner is resolved once, at creation, and written into the agent's own config** as `runner: <name>` (**P**, 4; designer A1). The order is New agent's choice, else the profile's `runner`, else a kit's, else the team's default runner (CPO clarification 6). After that, only an explicit change on the agent moves it. Changing the default, a profile or a kit affects new agents only. Without this, changing the default would silently move every agent that has none set, and delete their homes. The Default field's note: "Used for new agents. Existing agents stay where they are." `runner` is therefore not layered from kits at run time: a kit's or profile's `runner` is a creation-time seed, and the resolver reads it from the agent's own document.
- An unknown name is an error that names it ("Runner `x` doesn't exist on this server.") and is never a fallback (**P**, 3). Deleting a runner is refused while any agent, profile or kit names it, and each one is listed as a link (designer A5, CPO).
- Sessions and spawned agents run on their owner's runner (**Or**). A spawned agent's field is a read-only line, "Runs on its spawner's runner." (designer A6).
- **A Chief of Staff** (CPO clarification 12) starts on the team's default runner at onboarding. A Host runner is allowed only with the owner's acknowledgement, as Local is today. Afterwards the owner may move it **only to sandboxed runners**: never onto a Host runner later, and never back from sandboxed to Host. Today's code already does exactly this for runtimes (`chief-of-staff-service.ts:191`, `run-settings-section.tsx:196`).
- New agent with no runner available shows "Add a runner first" and links to Settings → Runners (CPO).

### 6.4 Status and "<runner> is unreachable"

- A runner's status is `ready`, `unreachable` (its Connection is down or its checks fail at a start) or `unavailable` (this machine's runner whose precondition is missing).
- Agents on a runner that isn't ready show "<runner> is unreachable" (the runner's label, e.g. "gpu-box is unreachable"; CPO clarifications 6 and 48), and waking fails with that message (**Or**). The label is stored with the error and with each undelivered message ("Not delivered yet: gpu-box is unreachable"). There is no failover. When the runner is ready again, the notice goes and the agent shows its usual errored state with its Restart (CPO clarifications 39 and 44).
- An SSH connection reconnects with capped backoff (1 s doubling to 60 s) (**P**).
- A dropped connection ends the processes it carried, as a server restart does. Their agents become `errored` with "<runner> is unreachable", and the next wake after reconnect resumes the session.

### 6.5 Reconcile per runner

Boot's reconcile becomes per runner, and runs at boot and on every reconnect:
- `isolation.list()` returns this server's workloads, found by the label `io.brownie.server=<serverId>`.
- Leftovers are stopped. A workload is **removed** when its agent is terminated or its runner of record (Postgres, the authority) is another runner, which happens after a move away from an unreachable runner (§6.6). Removal happens only after the runner's listing completed in full; a partial or failed listing removes nothing (**P**).
- Container and volume names carry a short server id (`brownie-<sid6>-<ref>`, `brownie-<sid6>-home-<ref>`), so two servers can share a Docker host (TL).
- The **server id** is a UUID created once in its own column, `team_settings.server_id`, outside the settings jsonb so no settings PATCH can change it (TL). The agent listener's status route returns it (§9.3).

### 6.6 Moving an agent (Or; P for the mechanism)

A runner change is a restart at the next safe moment, like any config change (**P**, 4). The restart job, under the workspace lock with no process running:
1. Stops the workload on the old runner.
2. Renames Claude's transcript folders through the drive API (**P**, 3): Claude keys them by the cwd (`projects/<encoded cwd>/`), and the cwd differs by runner. For the owner's and every session's config folder, `projects/<enc(old cwd)>` → `projects/<enc(new cwd)>`. Codex isn't keyed by cwd, and its resume takes the new cwd. Check 1 proves resume and fork after this (§15).
3. Removes the old workload (`isolation.remove`). An owned home is deleted. This machine's Host home is the host user's own (`capabilities.home: "user"`), so nothing there is deleted (designer A2).
4. **Rotates the agent's tokens** (the drive token and the agent listener token), so an old workload that comes back can neither write to the drive nor call the server (**P**, 3). rc.1 can't revoke a token, so drive rotation works by subject: a drive token's `sub` is `<principal id>.g<drive generation>`, the move bumps the agent's `drive_generation` and rewrites its ACL entries under the new subject, and the old token stops matching any entry within ~1 s (TL; proxy, 4). This stands in for revocation, which rc.1 lacks (§18). The listener token is revoked on the move too.
5. Starts on the new runner, which resumes the session from the drive.
6. **Moves its live spawned agents too**, each as its own move in the same operation, because a spawned agent runs on its spawner's runner (TL). A running spawned agent is stopped, not waited for (CPO clarification 29). A spawned agent left on another runner is refused at start (PR3's guard).

**A move waits for the workspace's other sessions** (CPO clarification 29). A move runs with no process running, so while another session of the workspace is live the move is pending, not an error. The agent shows "Moves to <runner> once its other sessions stop.", with the target runner's name (e.g. "Moves to gpu-box once its other sessions stop."), as a neutral notice. If PR4 has only the errored state for it, it uses this copy there, and PR8 makes it neutral.

**Moving away from an unreachable runner is allowed** (**P**, 4; designer A3). A move is an explicit human action, not failover. Steps 1 and 3 are skipped, step 2 runs (the drive is reachable), and the old workload is removed by the reconcile when that runner reconnects (§6.5). Writes still queued in the old sidecar's memory are lost; that's at most the last seconds of a transcript.

**The confirm** (**Or**; wording CPO clarification 11). It is shown on Save, not when the runner is chosen. While the page has an unsaved runner change, the save bar reads "Moves @dev to gpu-box when idle.":
- title "Move @dev to gpu-box?";
- body "Files in its home on <old runner> are deleted, and its browser is signed out of every site. Push code first.", where <old runner> is the runner it leaves (CPO clarification 37). The browser clause shows only when the agent has a browser profile, or, where that is awkward to know, whenever its browser is on;
- the muted line "Its drive folder, settings and sessions move with it."; when the agent has live spawned agents, "Its drive folder, settings and sessions move with it, and so do its 2 spawned agents. Running ones are stopped, and their homes are deleted too.", with the real count (CPO clarifications 21 and 29); with one, "…and so does its 1 spawned agent. If it's running, it's stopped, and its home is deleted too." (CPO clarification 44);
- button "Move @dev".
- **Old runner unreachable:** add "<old runner> is unreachable; its home is deleted when it's back.".
- **Old runner's home is `"user"`** (This machine (Host)): no confirm, unless the agent has a browser profile, which the move deletes (§11). Then the confirm has the same title and button, the body "Its browser is signed out of every site." and the muted line "Its drive folder, settings and sessions move with it." (CPO clarification 38).

After Save, Agent details' Runner row keeps the current runner with the hint "gpu-box · moves after this turn", and the page says "Moving @dev to gpu-box when idle.", never the restart line (CPO clarification 44). The confirm's pending label is "Moving…".

## 7. The drive

### 7.1 Infrastructure (Or)

Compose gains four services, **infrastructure only** (CPO clarification 10): Brownie itself keeps running on the host, and running it in a container belongs to the launch gate. The dev compose gets them, and CI brings up only these services from it. There's no second compose file: self-hosting runs `docker-compose.dev.yml` today, and a production compose waits for a real production path (proxy, 3):
- **postgres:18**, as today. An init script (fresh installs only) creates:
  - the database `mindmount`;
  - an owner role `mindmount_owner` for `migrate`;
  - the group `mindmount_app` (the migration creates it `IF NOT EXISTS`, so creating it first is safe);
  - a login role `mindmount_server IN ROLE mindmount_app`.

  Row-level security in mindmount is enabled but not forced, so the server must not connect as the owner.
- **rustfs** (S3), with the bucket created by the init step.
- **mindmount-migrate**: a one-shot `mindmount-server migrate` against Postgres directly (not through a pooler). It must complete before mindmount-server starts.
- **mindmount-server** `serve`, on 7070 (published on 127.0.0.1). It reads a config file (`MINDMOUNT_CONFIG`), because an issuers list can't be expressed in `MINDMOUNT_*` env (checked). The file has Brownie's issuer entry (§7.2). Any proxy in front needs a body limit of 72 MiB or more.

The check stack ran exactly this role setup: migrate as the owner, serve as `mindmount_server` (checks doc, shared setup).

The server reads `BROWNIE_DRIVE_URL`, which defaults to `http://127.0.0.1:7070`. Agents never reach the drive's HTTP API themselves; only their mount does. **Where each mount reaches the drive** (TL):
- **This machine, Host:** `BROWNIE_DRIVE_URL` directly.
- **Docker runners:** the sidecar is on the runner's drive network, where the relay (§9.2) answers as `drive:7070`. The relay forwards that port, and only that port, to:
  - this machine: the server's drive socket (`BROWNIE_DRIVE_SOCKET`, next to the agent socket), which the server pipes byte for byte to `BROWNIE_DRIVE_URL`;
  - SSH: a second reverse streamlocal forward over the runner connection, piped the same way.
- **SSH Host:** a second loopback TCP reverse forward on the remote (127.0.0.1 only).

The drive API's 72 MiB bodies stream through the pipe; nothing in the server parses them.

### 7.2 Brownie as the issuer (TL)

- **The signing key:** an Ed25519 key derived with HKDF from `BROWNIE_SECRET_KEY` (purpose `drive-issuer`), the same pattern as the vault key, so there's nothing new to store.
- **Verification:** `pnpm drive-issuer-key` (an argument to the server's entry point, `node apps/server/dist/index.js drive-issuer-key`, with a root script beside `start`; no new CLI, and `bwn` is the agent's tool, TL and proxy, 4) prints the public key (stable, because it is derived), and mindmount's issuer entry reads it as `public_key_file`. A JWKS URL was rejected: mindmount-server runs in compose, and fetching from Brownie on the host would need container-to-host networking and a start order. At boot the server mints a token and stats `/` to confirm mindmount accepts it. A mismatch fails boot with "The drive doesn't accept this server's tokens. Run `pnpm drive-issuer-key` and add the key it prints to mindmount's issuer config." (CPO-approved copy).
- **Tokens, minted by the server:**
  - Per workload: `sub` = the owner's principal id plus its drive generation (`<id>.g<n>`, §6.6), scope `fs:read fs:write`, TTL 1 h. It is rotated every 30 min while awake by rewriting the mount's token file, which the mount re-reads.
  - Server-only: `sub = brownie`, `fs:admin`, TTL 10 min, cached. Used for ACLs, anchors, links, copies, the file browser and session operations.
- No groups in tokens. Access is all `user:<id>` ACL entries, so an org-chart or grant change takes effect within ~1 s through the mount's feed, with no new token.

### 7.3 Layout and ACLs (P, CPO)

Everything is keyed on stable refs and ids, never names (**P**). Paths are drive paths. Each workload mounts the drive root, ACL-filtered, and `BROWNIE_DRIVE` names that path in the agent's env (**Or**: one env var):
- **containers:** `/home/agent/brownie`, a link in the home to `/home/agent/.drive/fs` (§7.5);
- **Host:** `~/.brownie/drive/<ref>`, beside `~/.brownie/run`. It isn't `~/brownie`, because `git clone …/brownie` lands there by default (TL, D54).
  - Before mounting, a dead FUSE mount at the mount point is lazily unmounted (`fusermount3 -uz`). A mount point that is neither a mount nor an empty folder fails the start with `MOUNT_FAILED`, and the log says why. Nothing is ever mounted over files.

An agent's own folder is `$BROWNIE_DRIVE/agents/<ref>`. Every path the server shows an agent (instructions, upload lines, notes) is that agent's real path, computed from its runner (CPO clarification 11).

| Path | Holds | ACL (nearest carrier replaces) | History |
|---|---|---|---|
| `/`, `/agents/` | every agent's folder is in `/agents` | no entries (admin only): only the server creates or changes what is directly in them | off |
| `/agents/<ref>/` | AGENTS.md (notes), files it shares, `skills/` (its own), `uploads/`, `downloads/` (Host), config folders below | `user:<owner>=rw`, plus `user:<m>=r` for **every manager up the chain**, from the same `managerChain` that `read_session` uses (CPO clarification 3; **P**, 3) | off |
| `/agents/<ref>/.claude-config[-<session ref>]/`, `.codex-home[-<session ref>]/` | `CLAUDE_CONFIG_DIR` / `CODEX_HOME`: transcripts, state | inherits the folder (owner rw, manager r) (CPO) | **off** (explicit anchor) |
| generated files: `settings.json`, the instruction file, `mcp.json`, Codex `config.toml` and `rules/` | written by the server (§7.6) | file carrier `user:<owner>=r` plus the managers' `r`. Checked: an agent's `rm`, `mv` over or rename of one is refused by the server (403), and so is deleting a link through a file path (400) | off |
| `…/.codex-home*/auth.json` | a **server link** to the account file | the link is visible; access is checked on the target | — |
| `/accounts/chatgpt/<account>/auth.json` | the live ChatGPT sign-in (§10) | `user:<a>=rw` for each agent whose effective credential is that account; **no managers** (CPO) | **off** |
| `/accounts/antigravity/<account>/` | the live Google sign-in of Antigravity | `user:<a>=r` for each agent whose effective credential is that account; **no managers** | **off** |
| `/library/<source id>/<skill>/`, `/kits/<kit>/skills/<skill>/` | shared skills (the Library synced in, kit skills) | per skill: `user:<a>=r` for each agent that has it (filtered by ACL, **Or**) | off |
| `/team/` | team files | `user:<subject>=rw` for every live agent, listed explicitly and rewritten on create, terminate and move (the server uses its admin token). No carrier uses `tenant:*`, so an old token after a move matches nothing (proxy, 3) | **on** (CPO clarification 4) |
| `/profiles/<name>/` | profile seed `files/`, `skills/`, `avatar.svg` | no entries (admin only) | off |
| `/avatars/<ref>.svg` | agent avatars | admin only | off |

**The ACL writer** (`drive/acl-sync.ts`) owns every entry. Agents never change ACLs (**Or**). It runs:
- on agent create and terminate;
- on any change in the manager chain (re-parent, terminate): it rewrites the subtree's ACLs from the org chart, idempotently, with no diffing (**P**);
- on an effective-config change (skills, credential, kits);
- on a Library or kit skill change;
- once at boot as a full reconcile (idempotent `PUT /v1/acl`).

**Skill links.** An agent's skills reach the harness through server links in its config folder:
- Claude: `CLAUDE_CONFIG_DIR/skills/<name>` → the skill's drive folder.
- Codex: `CODEX_HOME/skills/<name>`, or `.agents/skills` as the Codex adapter requires; the plan pins it.

Links are relative inside the root mount, so they resolve, and nothing is copied (**Or**). A Host runner's cwd is the drive folder, so `.claude/skills` there is a server link too.

### 7.4 Host mounts (Or, CPO clarification 1)

`mindmount mount ~/.brownie/drive/<ref> --server <drive address, §7.1> --token-file <file> --config <brownie tuning> --uid/--gid (own)`:
- **This machine:** a child of the server, recorded in the process journal.
- **SSH Host:** on an exec channel, so it ends with the connection.

Details:
- The token file is 0600 in `$XDG_RUNTIME_DIR/brownie/` (or `~/.brownie/run/`). Agents on a Host runner share one user, so they can read each other's token files. That's the same trust Host already carries, and it's accepted.
- **The root step:** rc.1 always mounts with `allow_other`, so a non-root `fusermount3` needs `user_allow_other` in /etc/fuse.conf. The runner check shows "To mount the drive, this machine needs `user_allow_other` in /etc/fuse.conf (one root step)." (CPO, clarification 1). This is a mindmount ask: make `allow_other` optional.
- **macOS** (This machine (Host) only) uses mindmount's NFS backend: same command, no sudo. SSH runners are Linux only (§13.3).

### 7.5 Docker mounts: the sidecar (Or)

One mount container per workload, `brownie-<sid6>-mount-<ref>`, from the pinned `ghcr.io/mindmount-ai/mindmount` image:
- `devices: /dev/fuse`, `CapAdd SYS_ADMIN`, `apparmor:unconfined` where AppArmor is on;
- the host share folder `/var/lib/docker/brownie-share/<sid6>/<ref>` at `/mnt/shared` with `rshared`, passed as `HostConfig.Binds` so the daemon creates it (checked: the Mounts API refuses a missing source; Binds creates it root-owned). It sits under `/var/lib/docker` because Docker Desktop on macOS keeps its VM's `/var/lib` private: that folder is the only shared mount there, and `rshared` is refused anywhere else under `/var/lib`. It needs the host's `/` to be a shared mount, which is the systemd default; the runner check has a row for it. The share sits under `/mnt` because Ubuntu 25.04 and later ship an AppArmor profile for `fusermount3` that allows FUSE mounts only under `$HOME`, `/mnt`, `/media`, `/tmp` and `/run/user`, and it applies to the helper inside the sidecar too (a mount at `/shared/fs` failed there with "Permission denied");
- `mount /mnt/shared/fs --uid <agent uid> --gid <agent gid> --token-file /run/mm/token --config /etc/brownie-mount.toml`, where the ids are the agent's (1000) **as the host sees them**. Under Sysbox the container has its own user namespace (check 3.4: `uid_map 0 165536 65536`, so 1000 is 166536), so the start creates the agent container first, reads its `uid_map`/`gid_map` (the identity for a plain container), then starts the sidecar. The maps are read on the runner's machine at `/proc/<pid>/uid_map` and `gid_map` for the container's init pid (SSH: `/bin/cat` through the Connection), never by an exec inside the container, so nothing the container holds can change the ids. A reader in the same user namespace as the process sees its map to the namespace's parent, so on a machine that is itself in a user namespace (Sysbox, LXC, Proxmox) a plain container's map isn't the identity. So the start first compares the links `/proc/<pid>/ns/user` and `/proc/self/ns/user`, both read on the machine through the Connection: the same namespace means the ids are 1000:1000 as they are. A different namespace, or a read that fails, maps through `uid_map` and `gid_map`. On macOS the daemon's machine is Docker's VM, so the maps are read by a root exec in the container there. The mount arrives in the running container through the parent bind;
- network `brownie-<sid6>-drive` (§9.4), not the agent's network.

The agent container binds the **share folder itself** (not its `fs`) at `/home/agent/.drive` with `rslave`. It needs no capability, no device and no token. The drive is at `/home/agent/.drive/fs`, and the start makes the link `~/brownie` → `.drive/fs` in the home. Check 3 showed why: a bind of `fs` taken after the sidecar mounted binds the FUSE mount itself, so after a sidecar restart the agent keeps the dead mount ("Transport endpoint is not connected"). With the parent bound, the new mount propagates in, and the agent never restarts. The mount is `nosuid,nodev` (mindmount's own options). This bind is the one host path an agent container sees, and what it shows is a FUSE mount. On a macOS Docker host, the share folder, its propagation and the cleanup helper all live inside Docker's VM; the binds are the same, because the daemon resolves them there (check 7).

**Stopping and cleanup** (check 3):
- The sidecar is always stopped gracefully (SIGTERM, 30 s grace). A sidecar killed hard leaves a dead FUSE mount on the host, because AutoUnmount doesn't run.
- Removing a workload deletes its share folder with a short helper container, run in this order:
  1. lazy-unmount any dead mount under it (`/usr/bin/umount -l -c`, deepest first);
  2. `/bin/rm -rf --one-file-system` the folder, so a mount the unmount missed is never deleted through (TL).
- The helper is root with `CapDrop ALL` plus `SYS_ADMIN` (the unmount) and `DAC_OVERRIDE` (the folders belong to other uids), `apparmor:unconfined`, network none, absolute paths and the fixed root `PATH`. It binds only `/var/lib/docker/brownie-share/<sid6>`, with `rshared`.
- A helper with every capability dropped can't do it (checked).

**Token delivery:** the server writes the token into the sidecar's tmpfs `/run/mm/token` through an exec with stdin, at start and at each rotation.

**Health:** the start waits for `/mnt/shared/fs/.mindmount/status` (bounded, 15 s; measured 0.42-0.44 s from sidecar start). A dead sidecar is a failed start ("The drive couldn't be mounted."). The sidecar has `restart: unless-stopped`; a restarted one needs the token written again, which the server does when the status check fails. Stop gives the sidecar 30 s for the flush.

### 7.6 What the server writes, and where (Or: nothing is copied)

`workspace.prepare` becomes `drive.prepare`, under the workspace lock, through the drive API with the admin token:
- **Claude:** `CLAUDE_CONFIG_DIR/CLAUDE.md` (the instruction file), `CLAUDE_CONFIG_DIR/settings.json`, and the MCP config as `CLAUDE_CONFIG_DIR/mcp.json`, passed with `--mcp-config … --strict-mcp-config`. The cwd is the home volume, which the server can't write, so today's `<workdir>/.mcp.json` goes.
- **Project config is never loaded** (**P**, 4). Claude runs with `--setting-sources user`, where "user" means `CLAUDE_CONFIG_DIR/settings.json`, generated and read-only. Codex loads a project's `.codex/config.toml` unless the project is marked untrusted (check 1), so the generated `config.toml` always carries `[projects."<cwd>"] trust_level = "untrusted"` for the agent's cwd, and a test keeps it there (TL; CPO clarification 23). An agent therefore can't loosen its settings through `~/.claude/settings*.json` or `~/.codex/` in its cwd, which the server can't read. Today's start-time checks for those (`checkProjectSettings`, the `.codex/` refusal) are deleted. Check 1 verifies all of it.
- **The agent's notes load every session** (CPO clarification 8). The notes are `$BROWNIE_DRIVE/agents/<ref>/AGENTS.md`.
  - **Claude:** the generated `CLAUDE.md` imports them with `@<that absolute path>`.
  - **Codex:** `CODEX_HOME/AGENTS.md` carries the notes inline, read at start, under "Your notes".
  - **Claude and a repo's instructions:** `--setting-sources user` also leaves out the cwd's `CLAUDE.md` (check 1). So Claude's generated `CLAUDE.md` says "When you work in a repo, read its CLAUDE.md or AGENTS.md first." Project settings stay off (CPO clarification 25).
  - **Host runners:** the cwd is the drive folder, so Codex's native cwd `AGENTS.md` already loads; the adapter leaves out the inline copy there, so nothing loads twice.
  - **The instruction text names the real path:** "Your notes: `<path>`. Keep what you want to carry forward there."
  - Check 1 asserts a note written in session 1 is in context in session 2, on both harnesses, and that it isn't duplicated on Host.
- **Codex:** `config.toml`, `rules/brownie.rules` and `AGENTS.md` in `CODEX_HOME`.
- **Both:** skill links, and the empty-folder scrubs as today, but through the API.

Each generated file gets a read-only file carrier, so an agent can't loosen its own settings. The rest of the config folder stays writable (**Or**). The check for hooks in skill frontmatter stays, reading through the API.

**Brownie's mount tuning file** (`/etc/brownie-mount.toml` in the sidecar, written by the server for Host mounts) sets:
- `rejected_names`: the rc.1 defaults minus what the harnesses need (check 1 measures which);
- `immediate_claim_names`: `*.lock` plus the lock names the harnesses use (check 1).

### 7.7 Sessions, Start over, uploads, file browser (Or)

- **Fork, re-fork, fork check, Start over and delete session** keep their logic (`cutClaudeSession`, `findRollout`, the anchors) but read and write through a `DriveFs` instead of `SafeFs`. A read is `GET /v1/files`, a write is `PUT`, and a move is `POST /v1/move`, server-side and atomic. Copying a sidecar tree is a server-side copy per file. The memory link (`projects/<enc>/memory`) becomes a server link.
- **Chat uploads** go to `/agents/<owner ref>/uploads/<stored>`. The message line is `[attached: ~/brownie/agents/<ref>/uploads/…]`, as the agent sees it (`$BROWNIE_DRIVE/…`). The git `info/exclude` step goes: uploads aren't in a repo any more.
- **The file browser** shows the agent's own drive folder through the API with the admin token (CPO clarification 5). The home volume isn't browsable (**Or**).
- **A new "Team files" page** at `/files`, rooted at `/team` (CPO clarifications 5 and 7):
  - a sidebar entry after Tasks, with a folder icon and a palette entry;
  - upload, new folder, edit, download and delete;
  - empty state: "No team files yet" / "Drop files here to share them with every agent. Agents find this folder at `team` in their drive." (on coarse pointers: "Upload files to share them with every agent. Agents find this folder at `team` in their drive.") / "Upload files" (CPO clarification 11);
  - delete happens at once with the toast "Deleted report.pdf · Undo". Undo is `POST /v1/restore` at the moment before the delete (checked: it brings a deleted `/team` file back). It's possible only because `/team` keeps history. Version restore stays out (CPO clarification 11).
- **The agent's Files page** (CPO clarification 11):
  - generated files open read-only with "Brownie writes this file. Change it in Configure." and a link;
  - the ChatGPT `auth.json` link never opens (`CredentialProtected`);
  - a muted footer: "Its home (`/home/agent`), where it clones and builds, isn't shown here."

### 7.8 Config in Postgres (Or; P for the shape)

- **One table, `config_documents`** (**P**, 4): `(owner_kind 'agent'|'profile'|'kit', owner_id, name, content text, hash)`, primary key `(owner_kind, owner_id, name)`. Its rows map 1:1 to today's files: `agent.yaml`, `persona.md` (today's `config/AGENTS.md`, renamed so it can't be confused with the agent's notes on the drive; TL, a CPO nit), `settings.json`/`codex.toml`, `mcp.json`, `profile.yaml`, `kit.yaml`.
- `ConfigStore`, `ProfileIndex` and `KitIndex` read and write rows instead of files. The resolver, validators, base-hash edits, raw tabs and the MCP tools (`get_agent`, `write_agent_file`, `write_kit_file`, `write_profile_file`) keep their contracts. The scan-into-table indexes (`profiles`, `kits` with `path`) become plain tables, and `path` goes.
- **File trees go to the drive:** skills, profile `files/` and avatars. Creating an agent from a profile copies `/profiles/<p>/files/*` → `/agents/<ref>/` and `/profiles/<p>/skills/*` → `/agents/<ref>/skills/`, by server-side copy per file. Saving an agent as a profile copies the other way.
- **Library sources:** a GitHub source is fetched by the server and written to `/library/<source id>/…`. A folder source (a path on the server's machine, including `~/.claude/skills`) is synced to the drive on each scan. The library sweep deletes drive folders, not `state/library`.
- **Kits and profiles move between servers by export** (**Or**). Export and import are a zip of the documents plus the drive trees; the format is pinned in the plan.
  - **What an export carries:** a profile carries its `files/`, its own skills and its avatar; a kit carries its own skills. Library skills stay references, and secrets go by name, never by value (CPO clarification 17).
  - **A missing reference:** an import that names something this server lacks is refused, with one message naming every missing item, grouped as secrets, kits, then Library skills: "This profile needs the secret GITHUB_TOKEN and the kit research, which this server doesn't have. Add them first." Kits use the same wording (CPO clarification 17).

### 7.9 The data folder and Projects are removed (Or)

**Deleted:**
- `BROWNIE_HOME` and every path helper in `workspace/paths.ts`;
- `host-bin.ts`, `links.ts` (project and skill symlinks), `mounts.ts` (the bind allow-lists), `safe-fs.ts` (outside its use by sign-in temp folders), `docker-data.ts`'s host folders;
- the tools folder;
- `state/`;
- the `projects` table and service, its routes, the MCP tools (`create_project`, `update_project`, `delete_project`, the projects part of `list_org_resources`), the `projects:` key in agent and kit config;
- the project lines in the instruction file and `additionalDirectories`;
- the web pages (`settings.projects.tsx`, the projects sections), and `path-field`/`/api/host` where only projects used them.

**What replaces Projects:**
- Sandboxed agents `git clone` into their home (**Or**), with the git credential helper (§10.4).
- Local agents use host paths (**Or**).
- Which repo to work on goes in the agent's instructions or its task (**Or**).

**Temporary server files** (sign-in homes, device-login homes) move to `os.tmpdir()/brownie-<uid>/`. They are created 0700 and deleted after use.

## 8. The home and the hardened container (Or; P on Docker inside)

### 8.1 The home

- **Volume:** one Docker volume per workload, `brownie-<sid6>-home-<ref>`, at `/home/agent`. It is the cwd.
- **First start:** it is created empty, and Docker copies the image's `/home/agent` into it.
- **Contents:** clones, builds, caches and mise tools all live there (`MISE_DATA_DIR` etc. under `~/.local`). The tools folder `/opt/brownie/tools` goes.
- **Lifetime:** kept across hibernate; deleted on terminate and on move (`isolation.remove`).
- **What termination deletes, as people read it** (CPO clarification 31, D55): the home goes at termination, and the drive folder 3 days later unless pinned (the reaper). People see "drive folder", never "workspace", in the dialogs, the pin lines and the docs. `<runner>` is the runner's display name:
  - terminate dialog, a runner with an owned home (Docker, SSH Docker, SSH Host): "Its home on <runner> is deleted now, with any code it hasn't pushed and its browser's sign-ins. Its drive folder is deleted 3 days later unless you pin it." (CPO clarification 37);
  - terminate dialog, This machine (Host): "Its drive folder is deleted 3 days later unless you pin it.", or with a browser profile (a Host agent's profile is deleted at termination too) "Its browser is signed out of every site. Its drive folder is deleted 3 days later unless you pin it.";
  - the browser parts show only when the agent has a browser profile, or, where that is awkward to know, whenever its browser is on; the what's-kept line is unchanged (CPO clarification 37);
  - what's kept, with a home: "The session history stays here for good. Its home on <runner> was deleted when it was terminated. Its drive folder (its files and settings) is deleted 3 days after that, unless you pin it."; on This machine (Host), the same without the middle sentence.
- **Docker-inside data** is its own volume, `brownie-<sid6>-docker-<ref>`, at `/var/lib/docker` (**Or**).
- **Downloads:** a volume `brownie-<sid6>-downloads-<ref>`, mounted at `/home/agent/downloads` in both the agent and its browser (§11).
- **Measuring and deleting** use the Docker API (volume inspect and remove); the helper containers in `docker-data.ts` go.

### 8.2 Container spec, plain Docker agent

| Field | Value |
|---|---|
| `User` | `1000:1000` from the first process; no root entrypoint, no uid remap (`HOST_UID`/`HOST_GID` deleted) (**P**) |
| `Entrypoint` | `/usr/bin/tini -- /usr/bin/sleep infinity` (absolute paths) |
| `CapDrop` | `ALL` |
| `SecurityOpt` | `no-new-privileges:true`; the default seccomp profile (none named) |
| `ReadonlyRootfs` | `true` |
| `Tmpfs` | `/tmp` (`rw,nosuid,nodev,exec,size=…`: Docker's default is `noexec`, which broke scripts in check 6), `/run/brownie` |
| `Mounts` | the home volume at `/home/agent`; downloads volume; the drive share folder (the parent of `fs`) at `/home/agent/.drive` (`rslave`), with `~/brownie` a link to `.drive/fs` (§7.5) |
| `NetworkMode` | the agent's own network (§9.4); no `ExtraHosts` |
| `Labels` | `io.brownie.server`, `io.brownie.agent-id`, spec hash, image id |

Notes:
- The ready marker (`/run/brownie/ready`) goes, because there's no entrypoint work to wait for. The start waits for the drive status and an exec that answers.
- Root execs from the server: the home scrub runs as the agent. The pid file and kill execs keep absolute paths and `ROOT_EXEC_ENV`.
- The image's `PATH` keeps the agent-writable folders (under `~/.local`), and root commands never use it (**CTO rule**).
- Commands the server runs as the agent (`runAsAgent`, such as the server-address check) and throwaways use `AGENT_SYSTEM_PATH`: the image's root-owned mise shims, then the system folders, so the image's `bwn` (a Node script) finds the image's Node. Root execs keep `ROOT_EXEC_ENV`, with nothing from mise.

### 8.3 Docker inside (P, 4)

Docker-inside containers keep a root entrypoint inside Sysbox: Sysbox maps the container's root to an unprivileged user namespace on the host. The entrypoint runs with the fixed root `PATH` and absolute paths, as today:
1. starts `/usr/bin/dockerd`;
2. sets the socket's group;
3. drops to the agent with `setpriv`, using explicit ids.

Differences from §8.2:
- `Runtime: sysbox-runc`;
- the data volume;
- `User 0:0`, set explicitly so an image's `USER` can't change it, and no `CapDrop ALL` (capabilities are namespaced, and dockerd needs them inside). The drop is explicit: `/usr/bin/setpriv --reuid=1000 --regid=1000 --init-groups`;
- `/run/brownie` is root's, mode 0755, in every mode; only this entrypoint writes there. The wait for dockerd is bounded: a failed marker is final, and a timeout reads as unknown;
- `no-new-privileges` **kept**: check 6 ran dockerd and an inner `docker run` with it. The entrypoint therefore drops with `setpriv`, never `su` or `sudo`;
- **no `ReadonlyRootfs`**: with it, Sysbox mounts the cgroup tree read-only and inner containers can't start (check 6).

Check 5: a Docker-inside agent's files stay unreachable from the host (pass).

### 8.4 The image

`images/base`:
- the entrypoint loses the remap and the tools chown;
- `bwn` stays baked at `/usr/local/bin/bwn`, and the server no longer bind-mounts its bundle. The image tag pins the CLI version: custom images build FROM base (**Or**);
- `/etc/gitconfig` sets the credential helper (§10.4);
- a Codex wrapper isn't needed: `rules/brownie.rules` forbids `codex logout` (§10.3).

New small images:
- `images/relay` (§9.2);
- the browser image is unchanged.

## 9. Agents reaching Brownie (P, 3)

### 9.1 What an agent reaches

The agent listener (MCP, `/api/secrets` for `bwn`, `/api/status`, the `/browser` relay, and new `/api/git-credential`), at `BROWNIE_URL`:
- **Docker isolation:** `http://brownie:7000` on the agent's own network, through the relay.
- **Host isolation:** the listener's address as that machine sees it. On this machine that's `http://127.0.0.1:<agentPort>`. On SSH Host it's `http://127.0.0.1:<port>`, a per-runner TCP reverse forward on the remote's loopback (`forwardIn`, bound to 127.0.0.1 only).

### 9.2 The relay (P, 3)

One container per Docker runner, `brownie-<sid6>-relay`, from `images/relay`, a minimal image with `socat`, run as the server's own uid:gid so it can open the server's 0600 sockets (on SSH, as the SSH user's uid:gid, read on the remote with `/usr/bin/id`, because sshd creates the forwarded sockets owned by that user with mode 0600) (the drive socket pipe likewise, TL). It has `CapDrop ALL`, a read-only root, no-new-privileges and `restart: unless-stopped`.

- **Networks:** the relay joins every agent network with the alias `brownie` and listens there on 7000 (the agent listener). It also joins the runner's drive network with the alias `drive` and listens there on 7070 (the drive, §7.1). Each port is offered only on its own network.
- **Where it forwards, and only there:**
  - this machine: the server's agent socket (`BROWNIE_AGENT_SOCKET`, default `$XDG_RUNTIME_DIR/brownie/agent.sock`, else `/tmp/brownie-<uid>/agent.sock`), bind-mounted into the relay alone. The socket file is bound, never its folder: the default folder is the server's runtime folder, which holds other files the relay has no business seeing. A server restart makes a new socket file, so the socket's identity is part of the relay's spec hash and the relay is recreated. The agent containers' hashes don't include it, so they keep running;
  - SSH with the tunnel: the reverse streamlocal socket the server forwards to on the remote (`~/.brownie/run/<sid6>/agent.sock`: each server on one SSH account has its own folder), bind-mounted into the relay;
  - SSH with a typed address: that address, over the relay's separate `brownie-<sid6>-relay-out` network. The typed address is for the agent listener only: the drive (7070) always goes through the reverse forward's drive socket (decision D82);
  - **this machine on macOS:** `host.docker.internal:<agentPort>` for 7000 and `host.docker.internal:<drive port>` for 7070, over TCP, because unix sockets don't cross into Docker's VM (CPO clarification 14). The relay keeps its own `relay-out` network for this. The listener binds 127.0.0.1 there as today, and the source check accepts what Docker's VM forwards from the host's loopback.
- **It can't bridge agents:** socat forwards to one fixed endpoint and routes nothing. Each listener binds the relay's address on its own network and accepts only that network's subnet (`bind=<relay ip>`, `range=<subnet>`), and the relay has `net.ipv4.ip_forward=0` and `net.ipv4.conf.all.forwarding=0`, so it forwards no packet between its networks. The listeners are re-made at every `ensure`. A test asserts that an agent can't reach another agent or the relay's other networks through it (**P**).
- **Reachability:** the server's listener also listens on that unix socket (new), next to its TCP binds for Host runners. `bind-hosts.ts` loses the Docker bridge gateway, and the source-CIDR check covers TCP binds only (the socket is reachable only by the relay).

### 9.3 The server-address check (Or)

`GET /api/status` on the listener returns `{ serverId }`. It is checked from the runner side:
- **on add and on each runner check:** a throwaway container on a probe network through the relay (Docker), or `curl` through the Connection (Host);
- **at every agent start:** `bwn status --server-id` as the agent, before the harness. On a match it prints `ok <id>`, and the start and the probe require that line, so an older `bwn` that ignores the flag can't pass.

A mismatch or a failure fails the start with "This runner reaches a different Brownie server" or "This runner can't reach Brownie". Plain `http` in a typed address shows a warning on the runner page (**Or**). The listener can bind beyond localhost through `BROWNIE_AGENT_HOST`, as today (**Or**).

### 9.4 Networks and egress (Or)

- **One bridge network per workload**, `brownie-<sid6>-net-<ref>`, with bridge name `brn<10 hex>` (≤ 15 characters). The agent, its browser and the relay are on it. Agents can't reach each other because they share no network.
- **Subnets:** Docker's default address pools run out at about 30 networks, so Brownie gives each agent network an explicit /28 from `BROWNIE_AGENT_SUBNETS` (default `10.213.0.0/16`, 4096 networks). Allocation is recorded in Postgres with the workload, and a create that hits an overlap picks the next free /28 (TL). A workload's network and its /28 are freed when its container stops (the last process out, so hibernation too), and on a move or termination. The next start allocates a /28 again under the same lock and makes the network under the same name, so the spec hash doesn't change. Reconcile frees the network of a workload that stopped without it (a crash).
- **The sidecar** is on `brownie-<sid6>-drive`, which reaches the drive and nothing else.
- **Egress:** the internet is open. Private ranges and the host are blocked; Brownie is reachable on-net through the relay, so the rules need no exception (**P**). The rules are root firewall rules the operator adds, documented in `apps/docs` (self-hosting → hardening):
  - `DOCKER-USER`, in this order:
    1. `-i brn+ -d <BROWNIE_AGENT_SUBNETS> -j RETURN`. Traffic inside an agent's own bridge (to the relay and its browser) passes; Docker's own isolation chains still drop traffic between agent bridges.
    2. `-i brn+ -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10 -j DROP`, and the same for IPv6 ULA and link-local.
  - `INPUT`, in this order:
    1. `-i brn+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`. Replies to the server's own connections pass: on Linux the server reaches a browser's forwarder at its container IP, and the reply comes in on the `brn` bridge;
    2. `-i brn+ -j DROP`.

  These rules need root, so they are **untested in the checks** (TL). The hardening PR tests them on a host where the operator can add them, and the docs give the exact commands.
- **On macOS** there are no rules to add: they would have to live in Docker's VM. The LAN check isn't run there; the row is always the warning "LAN not blocked" with the fix line "Agents here can reach your local network and this Mac. Docker on macOS can't block it; use a Linux machine for that." (CPO clarification 14). The `shared_root`, `storage_private` and `/dev/fuse` rows aren't run either: they describe Docker's VM, which the Mac's users can't reach, and the drive mount's health check at each start covers propagation and a VM without FUSE (TL, 3).
- **Detecting them:** the runner check starts a probe container on a `brn`-named probe network and connects, all at once, to three targets: the bridge gateway on port 1, the machine's default-route gateway on 53 then 80, and `169.254.169.254:80`. The row is ok only when every connect times out. Any connect or refusal means packets get through, and the runner page shows "LAN not blocked" (**Or**). A probe that gives no reading warns the same way. A pass isn't proof: a router that silently drops ports 53 and 80, on a machine with no metadata address, times out the way the rules do. The hardening docs say so.

## 10. Credentials (Or)

### 10.1 Claude

Unchanged: an env var (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`).

### 10.2 Codex API key

Delivered as env, never as a file: no file may hold it now (credentials stay in Postgres). `codex app-server` ignores `OPENAI_API_KEY` and `CODEX_API_KEY` in env (check 1). So the generated `config.toml` sets `model_provider = "openai-env"` with `[model_providers.openai-env] base_url = "https://api.openai.com/v1", env_key = "OPENAI_API_KEY", wire_api = "responses"`, and the key is in the process env alone. Check 1 ran every Codex turn this way, with no `auth.json` (TL; CPO clarification 23). ChatGPT-account agents keep the default provider and the `auth.json` link (§10.3).

### 10.3 The ChatGPT sign-in

- **Storage:** one live `auth.json` per account at `/accounts/chatgpt/<account key>/auth.json`. Only the agents using that account can read or write it; no managers (CPO). History is off.
- **How Codex finds it:** each such agent's `CODEX_HOME/auth.json` is a server link to the account file, so Codex reads and writes it in place.
- **Sign-in:** a device code on this machine (§12.3). The result is written to the drive with the admin token. Brownie never copies a human's `~/.codex` (**Or**).
- **`codex logout` is forbidden** by `rules/brownie.rules` (`prefix_rule(["codex","logout"], forbidden)`) and named in the instructions (**Or**). The rule is tested by parsing the rule file.
- **The server owns the refresh** (check 4, CPO clarification 28). Every agent on an account shares one refresh token. So:
  - The server refreshes each sign-in early: when its access token expires within 1 hour, or its last refresh is older than 7 days. Codex's own triggers are 5 minutes and 8 days.
  - It refreshes under a Postgres advisory lock per account, running Codex on a private copy, so Codex stays the OAuth client.
  - It writes the result into the account file in place with `If-Match`. Agents pick up the new tokens from the file, because Codex re-reads it before any refresh of its own.
  - A missing link is re-created at each start and by the server's sweep, and each one is logged.
  - The sweep removes a link that doesn't lead to the account's own file. The server also checks the links right after it rewrites the accounts' lists and after someone signs in again.
  - People see nothing of this unless the sign-in fails.
- **The race that's left:** an agent can still refresh on its own (a 401 mid-turn). If it races another agent, the loser adopts the winner's tokens from the file, unless OpenAI revokes the token family on reuse. That can't be checked without a live account; it would show as a lost sign-in (CPO clarification 28).
- **A lost race** shows as the agent's notice and an Inbox item (**Or**). It's detected as a 401/`refresh_token_reused` in the Codex stream, or as an unparseable or emptied file.
  - **The Inbox item is one per account**, updated in place, never one per agent (designer A7, CPO clarification 11). It reads "ChatGPT sign-in for X expired" over "3 agents can't run Codex until you sign in again.", where X is the account as Settings shows it. Its action, "Sign in again", links to Settings → Credentials.
  - Each affected agent gets a quiet notice row with the same link.
  - The push reads "ChatGPT sign-in expired", with no account name.

### 10.4 The `bwn` git credential helper (P, 4)

- **`bwn git-credential get|store|erase`**, git's helper protocol. On `get` it POSTs `{protocol, host, path}` to `/api/git-credential` with the process's agent token and prints `username`/`password`. `store` and `erase` are no-ops.
- **Settings:** a `git:` map in agent and kit config, `{ "github.com": <secret key> }`, resolved through the same grants as secrets.
- **Fails closed:**
  - an unlisted host, a secret that isn't granted, or a protocol other than https returns nothing, and git falls through to its own error;
  - a token is never sent to an unlisted host (**P**);
  - tokens never go in env.
- **Where it's configured:**
  - **Docker:** the image's `/etc/gitconfig`: `credential.helper = !/usr/local/bin/bwn git-credential`.
  - **SSH Host:** the agent home's `.gitconfig`.
  - **This machine Host:** nothing. The host user's git config is never touched; they use their own credentials (**P**).

## 11. The browser on the runner (Or)

- **Where it runs:** on Docker runners, the browser is a sibling container `brownie-<sid6>-browser-<ref>` on the agent's own network. Its profile is the volume `brownie-<sid6>-browser-<ref>`.
- **Mounts:**
  - the agent's home volume read-only at `/home/agent`, so `upload <path>` resolves the same paths (**Or**);
  - the downloads volume read-write at `/home/agent/downloads`.

  Files on the drive must be in the home to be uploaded; the instructions say so.
- **The forwarder port** isn't published. The server reaches it through `connection.connectTcp(<browser container IP>, 9410)`: a loopback connect on this machine, `forwardOut` over SSH. On macOS a container's IP isn't reachable from the host, so there the browser publishes 9410 on `127.0.0.1` with a random host port, and the server connects to that (TL).
- **The network's lifetime** (TL): the agent's network and its /28 (§9.4) are held while the agent's container **or** its browser runs, and freed when the last of them stops. A browser kept awake while its agent hibernates (a takeover, an open handoff request) keeps the network. A browser woken for a stopped agent makes the network first, under the same lock. Reconcile frees a network that neither runs on.
- **The agent shares a network with its browser**, so it can open the forwarder port directly. The forwarder refuses any connection without its token, and Chrome's own DevTools port listens only inside the browser container. The browser's traffic leaves through the agent's `brn` bridge, so the §9.4 egress rules cover it too.
- **Agents:** `AGENT_BROWSER_CDP` keeps pointing at the server's `/browser` relay (`ws://brownie:7000/browser` through the relay), so the gates stay in one place: setting off, cut, takeover, lazy start (TL). The cost is that frames cross the SSH connection twice on SSH runners; that's acceptable for v1.
- **Humans watch and take over** through the server as today. The CDP stream is carried over the runner connection (**Or**).
- **`browserSupport`** moves into the Isolation: `capabilities.browser`, plus a check. The "remote `DOCKER_HOST`" refusal goes.
- **Each runner's own Docker:** the browser container and its volumes live on the agent's runner's daemon, not the server's. The profile volume goes with the home: on terminate and on move (`isolation.remove`). A This machine (Host) agent's profile is deleted on a move too, so no volume is ever shared between the server's uid and the agent's 1000. Browser containers and profile volumes carry `io.brownie.server` and `io.brownie.runner`, and every remove and reconcile filters on both.
- **A Docker-inside agent and its browser** (TL): the agent is root in its own network namespace on the shared bridge, so it could take its browser's forwarder token off the wire and get past the server's gates on its own browser. It gains nothing on other agents or the host. This is accepted for Stack 1 and documented in the browser docs. Stack 2 moves the forwarder to TLS with a per-start certificate the server pins.
- **This machine, Host:** keeps today's browser container (**Or**). It mounts the agent's drive folder read-only at the same path, with downloads to `<drive folder>/downloads`. agent-browser must be on the host, checked with a notice as today.
- **SSH Host:** has no browser (**Or**). A This machine (Host) agent moved to an SSH Host runner loses its profile with the move, as any This machine (Host) move does, and its browser notice is the Host one (CPO clarification 55).

## 12. Processes and probes

### 12.1 The harness process

- **Docker:** today's hijacked exec transport, over the runner's dockerode, unchanged: pid file, comm check, `kill` execs, absolute paths.
- **Host:** this machine keeps `localTransport` and the journal. SSH Host uses an exec channel:
  - the command is wrapped with `setsid` and a pid file in `~/.brownie/run/<ref>.pid`;
  - terminate and kill run through `connection.run` with the same comm check;
  - the journal stores the remote pid and start time, and its reap runs `ps` over the Connection.

### 12.2 Env

`buildAgentEnv` loses its `runtime` argument. The Isolation adds:
- **Host:** the allowlist from the server env (this machine) or the SSH session's env (SSH Host), `bwn`'s folder first on `PATH`, and `HOME` (SSH Host: the agent's home folder). Commands run as the agent go through `/usr/bin/env -i`, so nothing else of the server's env reaches them. Their `PATH` is the agent's base `PATH`, because `bwn`'s shebang needs `node` from it.
- **Docker:** nothing beyond the image's env.

Both get `BROWNIE_URL`, `BROWNIE_DRIVE`, `BROWNIE_AGENT_TOKEN`, `CLAUDE_CONFIG_DIR`/`CODEX_HOME` (drive paths) and the credential env.

### 12.3 Where each harness call runs (P, 3; CTO: per call)

| Call | Today | Runs on |
|---|---|---|
| The version probe (`<bin> --version`, the image label) | the server's host | **the runner**: `isolation.probeHarness`, at runner add and check, and before each start's launch (cached per image or host binary) |
| The harness process | host or container | the runner |
| Claude Verify, API key | one real turn on the host | **the server**, by HTTP: `GET https://api.anthropic.com/v1/models` with the key (official API) |
| Claude Verify, OAuth token | one real turn on the host | **this machine**: one short turn in a throwaway container from the base image if this machine has Docker, else the host binary if Host runners are enabled, else "Verifying needs Docker or the Host runner on this machine." |
| Claude `setup-token` sign-in | a host PTY | **this machine**: the PTY on the host binary, or `docker run -it` of the base image |
| Codex model list, API key | `codex app-server model/list` on the host | **the server**, by HTTP: `GET https://api.openai.com/v1/models` |
| Codex model list, ChatGPT | the same | **this machine**: `app-server model/list` in a throwaway container, or the host binary, run on a copy of the live account file. If Codex refreshed it, the server writes the new file back with `If-Match` under the account's advisory lock, so the one-time refresh token is never spent and thrown away (TL) |
| Codex device-code sign-in | the host `app-server` | **this machine**, as above |

A credential belongs to the server, not a runner (**P**). There's no remote-PTY sign-in, and no upstream auth flow is re-implemented (**P**). The throwaway containers get the §8.2 hardening, a tmpfs `CODEX_HOME`/`HOME` and no drive; the result comes back over stdout (Codex `auth.json` via `cat`, then the container is removed).

### 12.4 `bwn`

`bwn` lives in the image (custom images build FROM base) or on the host, never on the drive (**Or**).
- **This machine Host:** the server writes a launcher for its own bundle to `os.tmpdir()/brownie-<uid>/bin/bwn` at boot.
- **SSH Host:** the server writes its own `bwn` (the CLI bundle) to `~/.brownie/bin/<sid6>/bwn` on the host before each start, atomically, and skips the write when it is unchanged. That folder is first on the agent's `PATH`, so the version always matches and the operator installs nothing. It needs Node.js 24 or later on the host, which the runner check reads (decision D88).

## 13. SSH runners (Or)

### 13.1 Adding

The admin enters host, port and user (any signed-in user; CPO clarification 2). Brownie then:
- generates an Ed25519 key pair for the runner, encrypted in the vault;
- shows the public key with "Add this to `~/.ssh/authorized_keys` on <host>." (copy button);
- on Connect, pins the host key on first connect after showing its SHA256 fingerprint;
- runs the checks (§13.3).

A changed host key later blocks the runner: "The host key changed." The admin can re-pin it with a confirm.

### 13.2 Isolation setting

The isolation is Docker (the default) or Host, chosen at add time and fixed after it. Changing it means a new runner. Host is offered only with the operator opt-in and shows the same risk note as today's local runtime (**Or**).

### 13.3 The checks (Or; P)

Each check is a row with ok, warning or failed status and the fix's copy. A row may also carry a note after the fix's command (`commandNote`) and a docs link (`link`). The rows are written in the plan and checked by the designer.

**SSH runners are Linux only**, in both isolations (**Or**, CPO clarification 18). The first row after the connection reads `uname -s`; anything but `Linux` fails it with "SSH runners need a Linux machine." and the runner can't be used. There's no SSH to a Mac, so SSH Host has no NFS mount and no Mac builds.

**Docker isolation:**
- the connection and host key;
- a Linux machine;
- Docker reachable as this user (the `docker.sock` access);
- streamlocal forwarding allowed (`AllowStreamLocalForwarding`), needed with a typed address too, because the drive always goes through the tunnel; the row fails when the drive's forward can't be made (**P**, CPO clarification 54);
- `/dev/fuse` present;
- the host's `/` is a shared mount (sidecar propagation);
- "Docker's storage is private": the storage roots from `docker info` (Docker, containerd, Sysbox) aren't traversable by others, statted by a helper container. A warning names the folder (check 5);
- Sysbox present (a warning only, affects Docker inside);
- the server address through the relay (§9.3);
- "LAN not blocked" (a warning; three targets, §9.4);
- plain http (a warning).

**Host isolation:**
- the connection and host key;
- a Linux machine;
- fusermount3 and `user_allow_other` (CPO clarification 1);
- `mindmount` at the pinned version;
- Node.js 24 or later, for the `bwn` the server writes there (decision D88);
- the harness binaries;
- glibc 2.35 or later;
- the server address.

They run on add, on demand (Check again), on reconnect, and the server-address and harness parts at each start.

### 13.4 The server address (Or)

- **Default: the reverse tunnel** over the SSH connection. Docker uses streamlocal into the relay; Host uses a loopback TCP forward. The server needs no public address.
- **Typed:** a host and port, or a URL, used by the relay (Docker) or directly (Host). On Docker it carries the agent listener only; the drive stays on the tunnel.

## 14. UI (the designer designs; this is the contract)

- **Settings → Runners**, any signed-in user (CPO):
  - the list, with each runner's status and its agents' count;
  - the default runner;
  - Add SSH runner (§13);
  - a runner page: checks, public key, host key, server address, warnings, delete (refused while agents name it).
- **The runner field:**
  - New agent, the agent's config (Run settings) and profiles/kits: a select of runners showing their status;
  - Host runners carry the risk note.
- **Moving:** changing the field is a move. The confirm uses the brief's copy (§6.6).
- **Notices:** "<runner> is unreachable · Open runner" on the agent; "ChatGPT sign-in for X expired, sign in again" (agent notice plus Inbox).
- **Team files page** (§7.7).
- **Removed:** Settings → Projects, the projects sections, the tools row, the "Local runtime" line in Settings → Team (now on the Runners page).
- **The designer's review** (`docs/designs/runners.md`, written from the review of ed2dc639) has the layouts and every copy line, with the CPO's rulings (clarifications 11-12) at its top. The plan builds from it. Among the agreed points:
  - **Add SSH:** a sheet (host, user, the name derived from the host, isolation; port and server address under More options) whose primary opens the runner page at its Setup section: key, Connect, fingerprint with "Trust and connect", then the checks.
  - **The host-key change:** an inline acknowledgement, not a dialog.
  - **The payload:** the agent carries its runner's name, label, status and capabilities, so the web never kind-checks. The runner list carries warning counts.
  - **The risk copy** names the runner and its user ("Host · full access").

**DESIGN.md amendments** this task makes (designer review):
1. Runtime → Runner wording in Forms, Agent details, the Chief of Staff lines and the badge ("Local · full access" → "Host · full access").
2. The Tools folder row (`ToolsRow`) and every Projects mention removed.
3. The Settings sub-nav gains Runners and loses Projects.
4. Nav order: Inbox, Tasks, Team files, Profiles, Kits, Skills, Schedules, Usage, Settings. Team files gets lucide `Folder`, `g f` and a palette entry. "File browser is not a nav item" stays true for the agent root, with Team files as the exception.
5. The file browser gains Team files as a root, plus Upload, New folder and Delete (with Undo), which don't exist today.
6. The empty-root state of the file browser: a heading, a muted line and an outline button, centred in the listing pane.
7. The host-key re-pin uses the Risk acknowledgement pattern, not a dialog.
8. File browser order: folders, then dot folders, then files, in every root (CPO clarification 30).

## 15. Must-pass checks (Or: before feature code)

**Results so far:** checks 2, 3, 5 and 6 pass, with findings folded into this spec. Check 1 passes with two Codex changes (§7.6, §10.2). Check 4 fails on the drive, so the server owns the ChatGPT refresh (§10.3). Check 7 (macOS Docker) passes, as evidence on Colima. See `docs/superpowers/specs/2026-12-19-runners-checks.md`.

Each check runs only in `tl-runners-*` containers, networks and volumes. They use Postgres on 5537, mindmount and RustFS on 9100-9119, and scratch in `/tmp/tl-runners`. Everything is removed afterwards. Evidence goes to `docs/superpowers/specs/2026-12-19-runners-checks.md`. **Any failure stops the work and goes to the CTO and the CPO.**

**Shared setup:** `postgres:17` (lz4), RustFS, `mindmount-server:0.0.1-rc.1` with a dev issuer key (`mindmount-server keys generate`, tokens via `token mint`), the `0.0.1-rc.1` mount image as the sidecar, and agent containers from `ghcr.io/usebrownie/brownie/base` with §8.2's spec.

### Check 1: Claude Code and Codex with config and transcripts on the drive

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` sit in a drive folder with history off. The cwd is the home volume. Real sign-ins come through the CTO, and only after Or's OK.

1. **Claude:**
   - one turn; a 10-turn tool loop (Bash, Edit, Write), which covers shell snapshots and checkpoints;
   - kill, then `--resume`: it must recall a fact from turn 1;
   - `--resume <id> --fork-session` from a cut copy written through the drive API (as `snapshot` will);
   - two processes in two config folders of one mount at once;
   - **the move:** rename `projects/<enc(/home/agent)>` to `projects/<enc(/tmp/tl-runners/hostcwd)>` through the API, resume with the other cwd, then fork. Watch that the `cwd` fields inside the JSONL don't break resume (**P**).
   - **notes:** a note written to the drive `AGENTS.md` in session 1 is in context in session 2 through the `@` import (CPO clarification 8).
   - **project config shut off** (**P**): with `--setting-sources user`, the drive-linked skills and the cwd's CLAUDE.md still load (record which memory files the flag affects), and a project `.claude/settings.local.json` with a hook doesn't run.
2. **Codex:** the same set with `codex exec` / `app-server`: `thread/resume`, `thread/fork`, the rollout found by name. Also:
   - the API-key env delivery (§10.2);
   - skills load from `CODEX_HOME/skills/<name>` (the drive link, §7.4);
   - the notes, inline (not duplicated with a Host cwd);
   - an untrusted project `.codex/config.toml` is ignored, including after resume (**P**).
3. **Recorded:**
   - every file name the harnesses create, with any `EPERM` from refused names, which sets `rejected_names`;
   - lock files and their names, which set `immediate_claim_names`;
   - `/.mindmount/errors` (any `ESTALE`, lost write);
   - the mount's memory after the run.
4. **Speed:** per-turn wall time and transcript append latency on the drive against a local disk folder, 10 turns each.
5. **Mount start time on wake** (**P**): container start to the status file ready.

**Pass:**
- no harness error;
- resume and fork recall correctly, including after the move;
- no lost write in `errors`;
- a median turn within 25% of local disk.

**On failure**, transcripts stay on the home volume, and the CPO takes it to Or (**Or**).

### Check 2: skills with +x on the drive

- Write `skills/x/run.sh` and `run.py` through the API and through the mount.
- `chmod +x`, then run `./run.sh` directly and through the interpreter (`bash run.sh`, `python3 run.py`).
- **Expected for rc.1:** direct exec fails (no exec bits); through the interpreter works. Record the exact errors.
- **Pass:** the interpreter path works. Skills run scripts through their interpreter until exec bits ship, and this check runs again then (**Or**).

### Check 3: mounting without root, and the sidecar

1. **Host, this machine:** as the unprivileged host user, run `mindmount mount /tmp/tl-runners/m`. Record the refusal when `user_allow_other` is missing (this host has none).
2. **Host, emulated:** a `tl-runners` container that stands in for a host with `user_allow_other` set. A non-root user there mounts through the system `fusermount3` helper, then reads, writes, unmounts and remounts.
3. **Sidecar:** the mount container (`/dev/fuse`, `SYS_ADMIN`, share folder `rshared`). The agent container (§8.2: user 1000, `CapDrop ALL`, no-new-privileges, read-only root) binds it `rslave`, then reads, writes, renames and appends. Restart the sidecar: does the agent see the new mount without its own restart?
4. **Sidecar into a Sysbox container:** a Docker-inside agent with the same bind.

**Pass:** 2, 3 and 4 work, and 1 fails only for `user_allow_other`.

### Check 4: one ChatGPT sign-in refreshed by several agents at once

- 3 to 5 agent containers, each with its own mount and token.
- Each `CODEX_HOME/auth.json` is a server link to `/accounts/chatgpt/test/auth.json`. The sign-in is a fresh device-code sign-in made for this test.
- Force a refresh in all of them at once: set `last_refresh` far in the past through the API, then start a turn in every agent within one second. Repeat 5 rounds.
- **Recorded:**
  - per round, whether every agent's turn succeeds;
  - whether a turn a minute later still works (the sign-in survived);
  - whether any agent's `auth.json` stopped being the link (rename);
  - whether `codex logout` is refused by the rules.
- **Pass:** the sign-in survives every round and no link is replaced. A survivable but lossy result is reported with numbers, and the server-side refresh fallback (§10.3) is decided on them.
- **Result:** fail on the drive (checks file). The server owns the refresh (§10.3).

Check 5: a Docker-inside agent's files stay unreachable from the host (pass).

### Check 7: Docker on macOS (spike, evidence on Colima)

A GitHub Actions workflow on `macos-15-intel` with Colima runs on its own branch, which is never merged. It proves four things:
- the drive stack, with the sidecar mount and its propagation into a running agent container;
- the agent container on volumes;
- the TCP relay to `host.docker.internal`;
- one agent turn, using a stub model API and no real credentials.

Colima isn't Docker Desktop, so the result is recorded as evidence on Colima. If Docker won't start on the runner, we stop and report.

### Check 6: the hardened container runs our usual stacks

In §8.2's container (and §8.3's for Docker inside):
- `pnpm install` and build of a small TypeScript repo (cloned with the credential helper against a public repo);
- `node` scripts;
- `python3 -m venv` with `pip install`;
- a `mise use` tool install into the home;
- Docker inside: `docker run` of an image pulled from `public.ecr.aws`.

Record what fails and the fix: tmpfs flags, env, paths.

**Pass:** all of it works with at most documented spec changes, which go back into §8.

## 16. Stack split (final; the plan has the tasks)

**Stack 1: this machine.** Each PR passes CI on its own:
1. `feat(drive)`:
   - mindmount in compose (init script, RustFS, migrate, server, pinned);
   - the drive client, generated from the pinned OpenAPI;
   - the issuer, `drive-issuer-key` and the boot check;
   - the ACL and anchor writer with its boot reconcile;
   - the server id.

   No agent behaviour changes.
2. `refactor(config)`:
   - `config_documents`;
   - agents, profiles and kits read from Postgres;
   - export and import of the documents.

   The file trees (skills, profile files, avatars, the Library) stay where they are until PR 4. Agents have no mount before PR 4, and nothing may be copied to bridge the gap.
3. `refactor(runners)`:
   - the interface, `runners`, the registry and the two this-machine runners on today's behaviour;
   - `runtime` deleted everywhere;
   - `runner:` in config;
   - spawns on the spawner's runner;
   - a minimal runner field in the web (the full one is PR 8).
4. `feat(runners)`, the file model, as two stacked PRs (proxy, 4): **4a** everything new below, so no agent path uses the data folder after it; **4b** only the deletions (the data folder and Projects removed):
   - the file trees and the Library moved to the drive, with export and import of the trees;
   - the drive mounts (host process, sidecar);
   - home volumes;
   - generated files on the drive;
   - sessions, uploads and the file browser through the drive;
   - Team files;
   - the data folder and Projects removed;
   - the git credential helper.

   Deleting the data folder pulls into this PR whatever lived there: the ChatGPT account file and the Codex key as env, browser storage as volumes, the relay's drive half (sidecars need `drive:7070` before PR 6), and uid 1000 without the remap. It's about 7,000 lines; the plan marks a split point (4a: the file model, 4b: the deletions) if review wants it smaller.
5. `feat(credentials)`: one Inbox item per lost ChatGPT sign-in, the expired notice, the logout rule, the per-call placement of §12, and the optional server-side refresh (§10.3).
6. `feat(runners)`, hardening:
   - the container spec;
   - per-agent networks, freed on stop;
   - the relay's agent half and the agent socket, the server-address check;
   - the egress docs and the LAN probe;
   - Docker inside per check 5 and check 6.
7. `feat(browser)`: the browser on the runner (sibling, volumes, the stream over the Connection).
8. `feat(web)`: Settings → Runners and the runner page, the full runner field, the move confirm, the notices, the Team files page, Export and Import (CPO clarification 15), DESIGN.md amendments, screenshots.

**macOS Docker** (CPO clarification 14) spreads across Stack 1:
- PR3 drops any Linux gate;
- PR4a has the share folder in the VM and the relay's drive half over TCP;
- PR6 has the relay's agent half over TCP and the LAN row's Mac line;
- PR7 has the browser's loopback-published port.

**Stack 2: SSH.**
1. The SSH connection: `ssh2`, keys, pinning, reconnect, the add flow API and the Add SSH runner screen, the checks, and `readFile` over SSH (`/bin/cat <path>` through `run`).
2. SSH Docker: the Docker API over SSH, the reverse tunnel into the relay, the typed address, the browser stream.
3. SSH Host: exec channels, mount, homes, reap.

Stack 2 runs end to end against a stand-in remote on this host: a Sysbox container with sshd and its own Docker on its own network. Real network and firewall behaviour, and the `DOCKER-USER` rules, go in the PRs' manual checks for Or (CTO).

## 17. Left to the plan

- The exact module layout (`apps/server/src/runners/{connection,isolation}/…`).
- The `config_documents` API on `ConfigStore`.
- The export format. Export and import get a minimal screen in PR 8 (CPO clarification 15): "Export" on the profile and kit pages downloads `<name>.brownie-profile.zip` / `<name>.brownie-kit.zip`; "Import" on the Profiles and Kits lists takes that zip and confirms with a toast ("Imported profile research"); a name clash is refused with "A profile named research already exists. Rename or delete it first." No merge and no overwrite in v1.
- The repo's dev compose uses the fixed volume name `brownie-pgdata`, so tests on a shared host use their own stack, never that compose (TL).
- Host mounts are at `~/.brownie/drive/<ref>`, away from the old default `BROWNIE_HOME` (`~/brownie`) and from a `brownie` checkout (D54). Pre-release, no migration; the self-hosting docs say the old `~/brownie` data folder can be deleted (TL).
- The Codex skills path.
- The check rows' copy (designer).
- The relay image's base and size.
- `rejected_names`/`immediate_claim_names` (from check 1).
- Docker inside's `ReadonlyRootfs`/no-new-privileges (from check 6).

## 18. Asks for mindmount (to the CPO, who passes them on)

1. Make `allow_other` optional (non-root host mounts without a root step).
2. Exec bits.
3. FUSE `forget` (memory grows with every inode seen).
4. Links scoped to a subtree, or links that resolve outside `--root` (**P**).
5. Folder server-side copy.
6. A cross-mount advisory lock, or `O_EXCL` claims for any name.
7. Cheaper small appends (under 256 KiB).
8. A refused delete returns success: `rm` of a read-only file, or of a link, returns 0 through the mount, and the file reappears. The server's refusal (403/400) shows only in `/.mindmount/errors`. The security holds, but the agent is misled. An unlink the mount can see is refused (no `can_write`) should fail at once with `EACCES`.
9. A killed mount leaves a dead FUSE mount that only a privileged lazy unmount clears (mindmount's own `cleanup-share.sh` says so). Unmounting on any exit would help.
10. Token revocation (by `jti` or by subject). Brownie stands in with a generation in the subject (§6.6), which goes when revocation ships.

Check 1's measurements and which items block transcripts on the drive go to the CPO after check 1 (CPO).
