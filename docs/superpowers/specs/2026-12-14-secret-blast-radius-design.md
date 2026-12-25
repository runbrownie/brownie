# Reduce secret blast radius: design

Task T-17. Product initiative: `docs/product/initiatives/secret-blast-radius.md` in the product bundle (main checkout only, not in this repo's tree; scoped with Or Levi and the CPO on 2026-12-14). This spec is the technical design; the decision log is in the T-17 decision issue.

## 1. Intent

Today every granted secret is a plain environment variable on every agent process. A stray `env`, a debug print, a verbose `curl` or an error dump puts real values into the model's context and the stored session, and from there an agent can copy them into a message, a task, a file or a public commit.

This change cuts that **accidental** blast at its source:

1. No secret value is in an agent's environment, on Docker and on the host.
2. `bwn run <command>` fetches all the agent's granted secrets from the server, gives them to that one command, and scrubs them from its output.
3. MCP servers that need secrets are wrapped in `bwn run` automatically.
4. The agent instructions say so and teach `bwn run`.

### Goals
- A secret value never appears in an agent process's env, in any file Brownie writes, or in plain `env` output.
- A command that needs secrets works with one prefix: `bwn run gh pr create …`.
- Output of a `bwn run` command never shows an injected value (raw, base64, URL-encoded) unless it is shorter than 6 characters (§5.4).
- Kits, profiles and agent.yaml keep the same `secrets: { ENV_NAME: key }` grant; form requests that grant secrets are unchanged.
- Existing stdio MCP servers whose env uses `${GH_TOKEN}` keep working with no config change.

### Non-goals
- Server-side masking of secret values in sessions, messages, tasks, the Inbox or push (dropped by Or, 2026-12-14).
- A git hook that refuses commits containing secrets.
- The Secrets Gateway (placeholders swapped by a proxy); it stays parked.
- Protecting model credentials (Claude's token, Codex's key); see §3.
- A pseudo-terminal in v1 (§5.6, pending Or's confirmation).

### Anti-goals (a failure even if it "works")
- A secret written to disk anywhere (a temp file, a generated config, a cache), even briefly.
- A silently broken MCP server: every server that can't be served is refused with a visible config issue.
- A compatibility layer or dual delivery path: every agent, kit and profile moves at once (pre-release, no migration).
- `bwn run` corrupting a binary or JSON-RPC stream (MCP stdio).

## 2. Threat model

**Protects against:** accidental disclosure by an agent that is not trying to leak: `env`, `printenv`, `set`, debug prints, verbose HTTP logs, error dumps, stack traces with env, a tool echoing its config. These are the common ways values reach the session today.

**Does NOT protect against** (stated plainly in the docs and the decision issue):
- A determined agent. It can run `bwn run sh -c 'printf %s "$GH_TOKEN" | rev'`, write a value to a file, or send it over the network. Scrubbing is a filter on output, not a sandbox.
- **The agent token stays in the agent's env, on both harnesses.** `BROWNIE_AGENT_TOKEN` is how the harness authenticates to the Brownie MCP server and how `bwn run` authenticates its fetch; there is nothing else to authenticate with. Whoever holds the token (the agent's own shell, anything it runs outside `bwn run`) can fetch every granted secret. Mitigations: the token is per process and revoked when the process exits; the `bwn run` child receives neither `BROWNIE_AGENT_TOKEN` nor `AGENT_BROWSER_CDP_HEADERS` (which embeds it) (§5.3); `bwn run` scrubs it from output (§5.4).
- Values transformed in ways other than raw, base64 or URL encoding (hex, gzip, JSON-escaped with unusual escapes, split across output with a long pause; §5.4).
- Values shorter than 6 characters, which are injected but not scrubbed (§5.4).
- Files and network traffic of a `bwn run` child: only its stdout and stderr are scrubbed.
- On the host runtime, the agent runs as the server's OS user and can reach Brownie's own files. Use Docker for agents you don't fully trust.

**What the agent can see, measured 2026-12-14** (presence only, no values printed):

| | Claude Code (Bash tool) | Codex (shell) |
|---|---|---|
| Model credential | not visible: `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` are in the Claude process env but Claude Code withholds them from Bash (verified in a live session) | not in env: the key is a file (`auth.json` linked to `keys/<ref>.json`), **readable by the agent** |
| Agent token | visible | visible (`shell_environment_policy = { inherit = "all", ignore_default_excludes = true }`) |
| Granted secrets | visible today, **gone after this change** | visible today, **gone after this change** |

The Codex shell policy stays `inherit = "all"`: the only remaining sensitive variable is the agent token, and `bwn run` needs it. The readable Codex key file is a model-credential issue, out of scope, and is noted in the docs.

## 3. How it works today (main 71e30f62)

- `apps/server/src/agents/start.ts` (~L333-349): for each effective `env` entry of kind secret, reads the `secrets` row and decrypts it with the vault; a missing or undecryptable secret fails the start (`secretStartError`, naming the env var).
- `apps/server/src/agents/runtime-spec.ts` `buildAgentEnv`: merges the decrypted values into the process env (`{ ...yamlEnv, ...secretEnv }`), for both runtimes.
- `apps/server/src/workspace/instructions.ts` (~L395): "Environment variables provided to you: GH_TOKEN, …".
- `apps/server/src/workspace/mcp.ts` `buildMcpJson`: copies the effective MCP servers into `.mcp.json`; `${NAME}` references stay literal and Claude expands them from the process env.
- `apps/server/src/harnesses/codex/mcp.ts`: an env value exactly `${NAME}` under the same name becomes `env_vars`; a bearer header becomes `bearer_token_env_var`; any other `${…}` fails the start.
- The agent listener (`apps/server/src/mcp/listener.ts`) serves `POST /mcp` (agent token) and `GET /api/status`; `LISTENER_ROUTES` lists every route with its auth class, checked by a test.
- `bwn` (`apps/cli`, `@brownie/cli`) is a single esbuild bundle. Docker agents get it read-only at `/opt/brownie/bin/bwn` (first on the image's PATH; the image also has a root-owned copy at `/usr/local/bin/bwn`). Host agents have no `bwn` on PATH. Today it is the human CLI (`login`, `logout`, `status`, reading `BROWNIE_URL`/`BROWNIE_TOKEN`).
- `BROWNIE_URL` (the agent listener URL) is set only for Docker agents.

## 4. Approaches considered

**Secret delivery to the command**
- ★ **Fetch over the agent listener at `bwn run` time** (chosen by Or): the token authenticates, the server checks the grant and logs, values exist only in bwn's memory and the child's env. Works the same on Docker and the host.
- Files (tmpfs, a mounted secrets dir): rejected by Or; a host agent runs as the server's OS user, so a file gives no separation, and the "nothing on disk" rule rules it out.
- Keep env and only scrub: doesn't stop `env` in the agent's own shell.

**Output handling** (§5.6)
- ★ **Plain pipes in v1** (proxy, certainty 3; sent to Or): MCP stdio speaks JSON-RPC over pipes and a pty corrupts it (echo, CRLF translation, measured); Claude's Bash tool and Codex's default exec aren't ttys, so no agent path reaches a pty. With pipes a child behaves exactly as without `bwn`.
- Pty when bwn itself is on a tty, via a Python bridge (the in-tree `credentials/sign-in/pty-bridge.ts`, extended for signal forwarding and resize; measured: SIGTERM reaches the child, exit 143 passes through) plus `python3-minimal` in the image: the fallback if Or keeps the pty. Kept as a seam (§5.6).
- node-pty (native addon): rejected; breaks the single-file bundle, ships a prebuilt native binary from npm, tied to the Node ABI.
- `script(1)`: rejected; loses the exit code on SIGTERM (measured) and has different flags on macOS hosts.

**Remote (HTTP) MCP servers with a secret header**
- ★ **Refuse with a config issue** (proxy 4, CPO agreed): the harness connects directly, so there is nothing to wrap. No shipped kit or profile has one today.
- A stdio-to-HTTP bridge inside bwn: works but is real protocol code; a follow-up when a real need appears.
- Server-side header fill: effectively the parked Secrets Gateway.
- Keep env delivery for those servers: contradicts goal 1.

## 5. Design

### 5.1 Server: the secrets endpoint

`POST /api/secrets` on the agent listener (every bound instance), auth class `"agent token"` in `LISTENER_ROUTES` (the classification test covers it).
- Auth: `tokens.verify(bearer)` → agent id; an ended process gets 401, exactly as `/mcp`.
- Grant check: resolve the agent's **current** effective config (`resolver.effective(agent, spawnerRow)`, the same resolution start uses, including a spawned agent's own kits and copied profile map; a spawner's secrets are never read). A grant removed since the process started is not returned (tech-lead call, certainty 4).
- For each effective `env` entry of kind secret: look up the `secrets` row by key and open it with the vault. Two env names may share a key.
- Response `200 { "secrets": [{ "env": "GH_TOKEN", "value": "…" }, …] }` with `Cache-Control: no-store`. An empty grant returns an empty list.
- Failure: a missing or undecryptable secret returns `409 { error: { code: "secret_unavailable", message } }` with the same sentence as the start failure (`secretStartError`), naming the env var only when it passes the strict display check, never the key. Nothing is returned partially (proxy Q5, certainty 4).
- Log: one structured line per fetch, following the existing audit convention (`app.log.info({ ...audit }, …)` in routes/agents.ts): `app.log.info({ agent: <ref>, names: [<env names>], outcome }, "secrets fetched")`. The time is the log line's own timestamp. **Never values.** No new table (proxy Q3, certainty 3; sent to Or). The request and response bodies are never logged (Fastify doesn't log bodies; the listener already redacts `authorization`).

### 5.2 Server: what the agent process gets

- `buildAgentEnv` loses its `secrets` input. Secret values never reach `AgentRuntimeSpec.env`.
- `start.ts` keeps the start-time check: it still looks up and opens every granted secret, so a missing or undecryptable one fails the start with today's message, and then **discards the values** (proxy Q5, certainty 4). The decrypted values must not be held beyond the check.
- `BROWNIE_URL`, today set only for Docker agents (to `config.agentUrl`), is set on **both runtimes** to the agent listener URL (host: `http://127.0.0.1:<agent port>`, the base a local agent's MCP URL already uses). It already means "where `bwn` reaches Brownie from inside an agent" (`bwn`'s config-store reads it), and the server never reads it as its own config, so one variable keeps one meaning (proxy review; not `BROWNIE_AGENT_URL`, which the server does read as config). Every `BROWNIE_*` name is reserved by prefix (`isBrownieEnvName`), so configs can't set it. `bwn run` reads `BROWNIE_URL` and `BROWNIE_AGENT_TOKEN` only.
- Host runtime: `bwn` on PATH. The server keeps a Brownie-owned directory `<BROWNIE_HOME>/bin` holding `bwn` (a symlink to `config.cliBundle`), and `buildAgentEnv` prepends it to a local agent's `PATH` (tech-lead call, certainty 3: placement may change). Docker is unchanged: the read-only mount at `/opt/brownie/bin/bwn` is already first on PATH. (#362: no root exec is added; any change to the image, the entrypoint or how `bwn` reaches PATH keeps root commands on absolute paths and the fixed system PATH, never the agent's PATH.)
- A literal `env:` entry (not a secret) stays a plain env var, as today.

### 5.3 CLI: `bwn run`

```
bwn run [--env TARGET=NAME]... [--] <command> [args...]
```

- Takes no secret names: it always injects **every** granted secret under its env name. `--env TARGET=NAME` adds an alias (the child also gets `TARGET` set to granted secret `NAME`'s value); Brownie writes it when wrapping MCP servers (§5.5); agents don't need it. An unknown `NAME` is an error.
- Runs `<command>` directly (no shell), resolved on the child's `PATH`. For shell syntax: `bwn run sh -c '…'`.
- Child env: bwn's own env, **minus `BROWNIE_AGENT_TOKEN` and `AGENT_BROWSER_CDP_HEADERS`** (the latter embeds the token; tech-lead call, proxy 5/5 on the token), plus every secret (overriding a same-named variable), plus the aliases.
- Outside an agent (no `BROWNIE_AGENT_TOKEN` or `BROWNIE_URL`): error "bwn run works only inside a Brownie agent." The human subcommands (`login`, `logout`, `status`) are unchanged.
- Fetch: `POST $BROWNIE_URL/api/secrets`, `Authorization: Bearer $BROWNIE_AGENT_TOKEN`, 10 s timeout. Values are held in memory only; nothing is written to disk.
- stdin: passed straight to the child (inherited fd), so pipes and interactive input behave as without bwn.
- stdout and stderr: each a pipe through its own scrubber (§5.4) into bwn's matching stream. Binary-safe (Buffers, never decoded as text).
- Signals: SIGTERM and SIGHUP received by bwn are forwarded to the child; SIGINT and SIGQUIT are forwarded only when bwn's stdin is not a TTY (on a terminal, Ctrl-C already reaches the child, which shares bwn's process group). bwn stays alive until the child exits and its streams drain.
- Exit status: the child's code; `128 + signal number` if the child died of a signal. bwn's own failures use 125 (fetch, auth, usage), 126 (not executable), 127 (not found), as `env(1)`/`docker run` do. Messages go to stderr, start with `bwn run:` and never contain a value.
- Values under 6 characters are injected but not scrubbed; bwn prints one stderr line naming them: "bwn run: GH_PIN is shorter than 6 characters, so it isn't masked in output." (proxy Q4, certainty 4).

### 5.4 The scrubber

For each injected value of 6 bytes or more, plus the agent token (label `BROWNIE_AGENT_TOKEN`), build byte patterns, each replaced with `••••NAME`:
- raw (UTF-8 bytes);
- base64, standard and URL-safe alphabets, without padding. Because a value embedded in a larger base64 payload (e.g. Basic auth `user:token`) encodes differently at each of the 3 byte alignments, include the stable core of each alignment (the encoded characters that don't depend on neighbouring bytes); drop any core shorter than 6 characters;
- URL-encoded (`encodeURIComponent`), plus the lower-case-hex variant and the form variant (`+` for space), each only when it differs from raw.

Matching: all patterns at once, longest first at each position (a small Aho-Corasick or a sorted-patterns scan; a handful of values). Two env names sharing a value use the first name in grant order.

**Overlap buffer:** after scrubbing a chunk, hold back the longest tail that is a proper prefix of any pattern; prepend it to the next chunk. The held tail is flushed (scrubbed) when the stream ends or after 100 ms with no new data, so interactive output is never stuck. Consequence (documented): a value split across two writes more than 100 ms apart is not caught. Each stream has its own buffer.

`bwn run env` therefore prints `GH_TOKEN=••••GH_TOKEN`.

### 5.5 MCP servers

Effective MCP servers are rewritten when Brownie generates the harness config (`.mcp.json` for Claude in `workspace/mcp.ts`; `config.toml` tables in `harnesses/codex/mcp.ts`). The user keeps writing `${GH_TOKEN}` exactly as today (CPO ruling 3a).

- **stdio server whose `env` references a granted secret** as a whole value `TARGET: "${NAME}"`: the entry's command becomes the absolute bwn path (Docker `/opt/brownie/bin/bwn`, host `<BROWNIE_HOME>/bin/bwn`), its args `["run", "--env", "TARGET=NAME", …, "--", <command>, …<args>]`, and the `TARGET` env entry is removed. A same-name reference (`GH_TOKEN: "${GH_TOKEN}"`) needs no `--env`; every granted secret is injected anyway. Literal env entries and non-secret references (a yaml `env:` literal) stay as they are. A same-name entry (`GH_TOKEN: "${GH_TOKEN}"`) is **removed** from the server's env too: the variable no longer exists in the harness's env, so leaving it would be a missing-variable error (Claude) or an empty `env_vars` passthrough (Codex).
- **Codex only:** Codex starts an MCP server with a small default env (HOME, PATH, USER and the like) plus the table's `env`/`env_vars`, not its own full env. Verified 2026-12-14 against the installed Codex 0.172.0 binary, which carries rmcp's default MCP env list; PR 3 re-checks it end to end with a smoke run. A wrapped server's table therefore gets `env_vars = ["BROWNIE_AGENT_TOKEN", "BROWNIE_URL"]` so `bwn` can authenticate. Claude starts stdio servers with its own env, which already holds both.
- **A secret referenced anywhere else in a stdio server** (inside `args`, or mixed with text in an env value): a config issue, and the server is left out of the generated config. Copy (tech-lead draft, CPO may edit): "Secrets can only be a whole env value of a local server: set `NAME: \"${SECRET}\"` in its env." This was already a start failure on Codex.
- **A remote (HTTP) server whose header or `url` references a secret:** a config issue, and the server is left out (CPO ruling 3b; copy: "Secrets can't go in a remote server's headers: the agent would be able to read them. Run the server locally (stdio) instead."). Codex's `bearer_token_env_var` / `env_http_headers` translation is used only for non-secret variables after this.
- The `brownie` server is unchanged (`Bearer ${BROWNIE_AGENT_TOKEN}`, expanded by the harness).
- "Left out" means the agent still starts; the issue shows in Configure and the start posts it as a notice (type `mcp_left_out`, "MCP server {server} was left out: {message}", carried like `browserNotice`), so nothing breaks silently. On Codex this applies to the secret refusals only; the existing non-secret refusals (an unsupported server type, a renamed non-secret variable) still fail the start, as today.
- Validation: whether `${NAME}` is a secret depends on the effective config (a kit's `mcp.json` may reference a name only the agent.yaml grants), so: per file (`apps/server/src/profiles/validate.ts` `validateEffective`, `apps/server/src/kits/validate.ts`, `apps/server/src/agents/config-validate.ts`; `packages/shared/src/agent-policy.ts` needs no change, since agent-actor writes already refuse every `${…}` in an MCP server) both issues are **warnings** when the file's own `secrets:` names `NAME`, never errors, so no existing kit or profile becomes unsaveable; at start the effective config decides, and a refused server is left out with a start notice (tech-lead call, certainty 4).

### 5.5a Permission rules follow `bwn run`

Claude's deny/ask rules match the Bash command by prefix, and Codex's `prefix_rule(… decision="forbidden")` likewise, so `bwn run git push --force` would slip past `Bash(git push --force:*)`. When Brownie writes the harness settings it mirrors every command-prefix rule for the wrapper: for each Claude `permissions.deny` and `permissions.ask` entry of the form `Bash(<prefix>…)`, it adds `Bash(bwn run <prefix>…)` and `Bash(bwn run -- <prefix>…)`, and the same with the absolute bwn path (`autoMode.soft_deny`/`hard_deny` are prose rules for the classifier, not patterns, so the `autoMode.environment` line below covers them); for each Codex forbidden prefix it adds `["bwn", "run", …prefix]` and `["bwn", "run", "--", …prefix]`, and the same with the absolute bwn path. Mirrored rules are generated, never written back to the user's files. Claude's `autoMode.environment` gets one line saying `bwn run <command>` runs `<command>` with the agent's secrets, so the auto-mode classifier judges the inner command. Claude additionally gets `Bash(bwn run * <base>)` and `Bash(bwn run * <base> *)` twins (for `bwn` and the absolute path), where `*` stands for anything between `run` and the command, so `bwn run --env … <cmd>` is largely covered on Claude. Those wildcard twins can over-match a short base (a rule on `rm` also catches `bwn run --env X=1 rm`, which is intended, but also any `bwn run` line that merely contains the word in that position); we accept that, since it errs towards asking. Codex's prefix rules can't express `--env`, so `bwn run --env … <cmd>` is a known gap there. Antigravity's `command(...)` deny rules get the same `bwn run` and `bwn run --` twins (and the absolute path's), a `command(regex:<r>)` rule with the `bwn run` tokens as literal tokens before the pattern; they have no `--env` twins either (`--env` is unbounded and agy matches token by token), the same accepted gap as Codex's prefixes (Antigravity spec §7). This restores parity with today; it doesn't close `bwn run sh -c …`, which evades prefix rules exactly as `sh -c` does today (determined agent, out of scope). Tech-lead call, certainty 4.

### 5.6 The pty seam

v1 uses pipes only (§4). `bwn run` keeps the child launch behind one function, `launch(command, env): { stdout, stderr, exit }`, so a pty launcher can be added for the tty case (bwn's stdin and stdout both a tty) without touching the fetch, the scrubber or the exit handling. If Or keeps the pty, the plan adds: `python3-minimal` in the image (called by absolute path `/usr/bin/python3 -I -S`), the in-tree bridge extended with signal forwarding and SIGWINCH relay, a host probe like the sign-in's `import pty` check, and pipes as the fallback with one stderr note. In pty mode stdout and stderr merge into one stream.

### 5.7 Agent instructions (CPO copy)

Replaces the "Environment variables provided to you" line in `workspace/instructions.ts`, shown only when the agent has grants:

> Secrets granted to you: GH_TOKEN, NPM_TOKEN. They aren't in your environment, so `env` won't show them. To run a command that needs them, use `bwn run <command>` (for example `bwn run gh pr create …`). It gives that one command every granted secret under these names, and its output shows them as ••••NAME. Never write a secret's value to a file, message or commit.

### 5.8 Web and docs (copy only; no designer)

There is no new UI. `••••NAME` is plain text wherever it appears. The CTO ruled out a designer: the changes are CPO-ruled copy plus removing one action.
- Settings > Secrets description (`apps/web/src/features/settings/secrets-section.tsx`): "Secrets agents can use with `bwn run` when their configuration grants them. Values can't be viewed after saving."
- MCP dialog (`features/config/mcp-dialog.tsx`, `insert-secret.tsx`): "Insert secret" stays on stdio env rows and is removed from header rows.
- Docs (`apps/docs/.../self-hosting/kits.md`, `profiles.md`, `configuration.mdx`, `concepts/kits.md`, and any page describing secrets as env vars): secrets are granted, not in the env; `bwn run`; MCP wrapping and the remote-header limit; and this threat-model paragraph (CPO copy):

> Secrets stay out of agents' environment and command output, so a stray `env`, a debug print or an error dump doesn't leak them into a session, message or commit. This guards against accidents, not against an agent that deliberately reads its secrets. For that, grant each agent only what it needs. An agent on the host runtime can also reach Brownie's own files, so use Docker for agents you don't fully trust.

## 6. PR split (stacked; each independently reviewable)

1. **PR 1: spec, plan and the server endpoint.** `POST /api/secrets` (auth, grant check, log line, errors), `BROWNIE_URL` on both runtimes, `<BROWNIE_HOME>/bin/bwn` on a host agent's PATH. Additive: secrets are still in the env.
2. **PR 2: `bwn run`.** The CLI subcommand: fetch, child env, `--env` aliases, the scrubber with overlap buffer, signals, exit codes, the launch seam. Additive.
3. **PR 3: the cutover.** Secrets out of `buildAgentEnv`; the validate-and-discard start check; MCP wrapping and the two new config issues (Claude and Codex); permission-rule mirroring; the agent instructions; test fixtures off secrets-as-env. After this, no agent has a secret in its env.
4. **PR 4: web copy and docs.** Settings copy, "Insert secret" off header rows, the docs and the threat model.

## 6a. Rollout

- **Deploy order:** the stack merges together; deploying it is a normal server deploy (build, restart). No image rebuild is needed: Docker agents get `bwn` from the host's CLI bundle through the read-only mount at `/opt/brownie/bin/bwn`, which is first on PATH and shadows the image's copy.
- **Restart:** a server restart stops every agent process (shutdown waits for every process to exit and revokes its token; boot reconciliation stops leftover containers), so after the deploy no running agent still holds secrets in its env. Until that restart, agents started before the deploy keep the old env: "no agent has a secret in its env" is true only once the server has restarted.
- **Rollback:** a plain revert and redeploy. No data changes (unless Appendix B1 is taken).
- **Acceptance:** after PR 3, a manual end-to-end pass on a test instance (never the live one), recorded in the PR body (plan Task 14b).

## 7. Testing

- **Synthetic secret values only**, never real ones (e.g. `synthetic-gh-0123456789`).
- Server: endpoint auth (no token, ended process, other agent's token), grant check (kits, profile, spawned agent, revoked grant), shared keys, 409 on missing/undecryptable, the log line has names and no values; `LISTENER_ROUTES` classification; `buildAgentEnv` never contains a secret value (both runtimes) and contains `BROWNIE_URL`; start still fails on a missing secret.
- Scrubber (pure unit tests): raw, base64 (both alphabets, all 3 alignments, embedded in Basic auth), URL variants; splits at every byte offset across two writes; the idle flush; binary passthrough; short values unscrubbed; longest-match; the agent token.
- `bwn run` (spawning real child processes, fetch stubbed with a local test server): env injection, no `BROWNIE_AGENT_TOKEN` in the child, `bwn run env` shows `••••NAME`, stdin passthrough, a JSON-RPC echo round-trip unchanged, exit code and `128+n` on SIGTERM, 125/127 paths, outside-an-agent error.
- MCP generation: stdio wrap with and without `--env`, same-name entries removed, Codex `env_vars` for the token and listener URL, secrets in args / mixed values refused, HTTP header refused, Codex tables, `brownie` server untouched.
- Permission mirroring: Claude deny/ask/autoMode rules and Codex forbidden prefixes get their `bwn run` variants.
- Existing fixtures that rely on secrets reaching the process env move to literal `env:` (e.g. `runtime/docker/docker.int.test.ts` configures the fake Claude through secrets).
- Instructions text; web copy (component tests).
- Manual acceptance after PR 3 (test instance; Claude and Codex; Docker and host): `env` shows no value; `bwn run env` shows only `••••NAME`; `bwn run gh auth status` works; `bwn run git push` to a scratch repo works; a wrapped stdio MCP server works; a deny rule fires through `bwn run`.
- Integration: an assembled start (existing `assembled.test.ts` patterns) on Docker and local runtimes, asserting the spec env holds no secret value.

## 8. Decisions

| # | Decision | Source | Certainty |
|---|---|---|---|
| D1 | Pipes only in v1; pty behind a named seam | proxy (Or pending) | 3 |
| D2 | Remote MCP with a secret header: refused with a config issue, server left out | proxy, CPO | 4 |
| D3 | Fetch logged as a structured server log line (agent, time, names), no table | proxy (Or pending) | 3 |
| D4 | Scrub values ≥ 6 chars; shorter injected with a stderr note | proxy | 4 |
| D5 | Start-time check kept (validate, discard); fetch fails whole with 409 | proxy | 4 |
| D6 | Child gets no agent token (nor AGENT_BROWSER_CDP_HEADERS); bwn scrubs the token | CTO, proxy | 5 |
| D7 | Host `bwn` via `<BROWNIE_HOME>/bin` prepended to PATH | tech-lead | 3 |
| D8 | Grant check against the current effective config at fetch time | tech-lead | 4 |
| D9 | stdio MCP auto-wrapped with `--env TARGET=NAME` aliases; secret in args/mixed refused | CPO (wrap), tech-lead (mechanism) | 4 |
| D10 | Reuse `BROWNIE_URL` (listener URL) on both runtimes; no new variable | proxy review, tech-lead | 4 |
| D11 | Overlap buffer holds a pattern-prefix tail, flushed after 100 ms idle | tech-lead | 4 |
| D12 | Codex shell policy stays `inherit = "all"` | tech-lead | 4 |
| D13 | Instructions, Settings and docs copy | CPO | 5 |
| D14 | No UI beyond copy; no designer | CTO, CPO | 5 |
| D15 | Permission rules mirrored for `bwn run` (Claude deny/ask/autoMode, Codex forbidden) + autoMode.environment line | tech-lead | 4 |
| D16 | New MCP issues are per-file warnings; the effective config at start decides | tech-lead | 4 |
| D17 | Child also loses `AGENT_BROWSER_CDP_HEADERS` | tech-lead | 4 |

## 9. Left to the builder
- The exact matching algorithm and the module layout of the scrubber.
- How the host `bin` symlink is created and kept current (server boot is fine).
- Test file placement, following the repo's existing patterns.
