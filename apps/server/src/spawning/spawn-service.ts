import { randomUUID } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import {
  type AgentConfigFile,
  agentText,
  CHIEF_LOCKS,
  HARNESSES,
  harnessIdSchema,
  refOf,
  sendMessagesBodySchema,
  spawnCheck,
} from "@brownie/shared";
import { eq } from "drizzle-orm";
import type { RuntimeLog } from "../agents/agent-runtime.ts";
import type { Effective } from "../agents/config-resolver.ts";
import type { AgentConfigStore, ConfigAgent } from "../agents/config-store.ts";
import type { EventStore, Exec, PendingRow } from "../agents/event-store.ts";
import {
  agentYamlText,
  copyFiles,
  type ProfileCopy,
  readProfileCopy,
} from "../agents/profile-copy.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import { type AclSync, syncAfterOrgChange } from "../drive/acl-sync.ts";
import type { Workspace } from "../drive/workspace.ts";
import { FieldError } from "../errors.ts";
import type { SpawnArgs, SpawnResult } from "../mcp/tools/spawn-agent.ts";
import type { Router } from "../messaging/router.ts";
import type { PublishPrincipal } from "../principals/principal-events.ts";
import {
  type AgentRecord,
  agentRecords,
  createPrincipal,
  HandleTakenError,
  mentionOfPrincipal,
  principalsByHandles,
} from "../principals/principal-store.ts";
import { resolveText, UnknownMentionsError } from "../principals/principal-text.ts";
import { SYSTEM, viewerOfAgent } from "../principals/viewer.ts";
import type { ProfileIndex } from "../profiles/profile-index.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import { WorkspaceError } from "../workspace/errors.ts";
import { spawnHandle } from "./handle.ts";
import { maySpawn } from "./may-spawn.ts";

type Profile = Awaited<ReturnType<ProfileIndex["loadValid"]>>;
/**
 * What a spawn copies (spec §8.1): the profile's files, with agent.yaml keeping the profile's own `credential` (§9.4).
 */
type Copy = {
  profileName: string;
  profile: Profile;
  copy: ProfileCopy;
  files: Partial<Record<AgentConfigFile, string>>;
  /** The profile's own credential, if it names one. */
  credential: string | undefined;
  /** The copy runs in bypass mode, which needs a sandboxed runner: its spawner's must be one. */
  bypass: boolean;
};

type Refused = { ok: false; message: string };

const SHUTTING_DOWN = "Brownie is shutting down; spawn again after it restarts.";
const CANT_SPAWN = "You can't spawn agents.";
const cantSpawn = (profile: string) => `You can't spawn profile ${profile}.`;
const missingOrInvalid = (profile: string) =>
  `Profile ${profile} is missing or invalid; ask your manager to fix it.`;
const bypassUnsandboxed = (profile: string) =>
  `Profile ${profile} runs in bypass mode, which needs a sandboxed runner. Spawned agents run on your runner, which isn't sandboxed, so you can't spawn it.`;
const localRiskUnsandboxed = (profile: string, label: string) =>
  `Profile ${profile} uses ${label}, which needs a person's confirmation on a Host runner. Spawned agents run on your runner, which is a Host runner, so you can't spawn it.`;
const fail = (message: string): Refused => ({ ok: false, message });
/** I2 §6.2: spawning follows the running process's config; a tool call always has one, so this is a guard. */
const notRunning = (handle: string) => fail(`@${handle} isn't running.`);

/**
 * `spawn_agent` (S7 §5.2): pre-checks without a lock, materialize outside any lock, then one locked transaction that
 * re-checks everything and writes the child, its brief, its `spawned` event and the peer rows. The child's config is a
 * profile copy; it takes its spawner's credential at each start when the profile names none.
 */
export class SpawnService {
  private readonly now: () => number;

  constructor(
    private readonly d: {
      db: Db;
      store: EventStore;
      profiles: ProfileIndex;
      workspace: Workspace;
      configs: Pick<AgentConfigStore, "create" | "discard" | "parse">;
      router: Pick<Router, "persistPeerEvents" | "handOffRows" | "handOffBrief">;
      runtimes: Pick<AgentRuntimes, "startedOf">;
      /** The live runners: whether the spawner's runner, which the child runs on, is sandboxed (bypass needs it). */
      runners: Pick<RunnerRegistry, "get">;
      log: RuntimeLog;
      /** The closing latch (spec §5.2 step 1). */
      closing(): boolean;
      /** Tells the browsers about the new agent once its transaction has committed. */
      publishPrincipal: PublishPrincipal;
      /** Runners spec §7.3: the spawned agent's folder and its /team entry, before its brief is handed off. */
      acl?: Pick<AclSync, "syncAgent" | "syncReportsOf" | "syncTeam">;
      random?: () => string;
      now?: () => number;
    },
  ) {
    this.now = d.now ?? Date.now;
  }

  async spawn(callerId: string, args: SpawnArgs, callId: string | null): Promise<SpawnResult> {
    if (this.d.closing()) return fail(SHUTTING_DOWN);
    const caller = await this.d.store.agentByIdSystem(callerId);
    if (!caller) return fail(CANT_SPAWN);
    // A Chief of Staff never spawns: nothing may report to it (spec §3.2).
    if (caller.chiefOfStaff) return fail(CHIEF_LOCKS.manages);
    // I2 §6.2: may_spawn is what the running process started with.
    const started = this.d.runtimes.startedOf(caller.id);
    if (!started) return notRunning(caller.handle);
    if (!maySpawn(caller, started.config)) return fail(CANT_SPAWN);
    if (!started.config.maySpawn.includes(args.profile)) return fail(cantSpawn(args.profile));
    const rawDesc = args.description.trim();
    if (!rawDesc || rawDesc.length > 500) return fail("Give a description of 1 to 500 characters.");
    const body = sendMessagesBodySchema.shape.body.safeParse(args.prompt);
    if (!body.success) return fail(body.error.issues[0]?.message ?? "The prompt is invalid.");
    // Spec §4.3: mentions in the description and the brief are stored as `<@ref>`; an unknown ref refuses the spawn.
    let desc: string;
    let prompt: string;
    const warnings: string[] = [];
    try {
      // As the spawner sees them (vis §4.2): a Chief of Staff it can't see is an unknown ref.
      const viewer = await viewerOfAgent(this.d.db, caller.id);
      const [d, p] = await Promise.all([
        resolveText(this.d.db, rawDesc, "agent", viewer),
        resolveText(this.d.db, body.data, "agent", viewer),
      ]);
      desc = d.text;
      prompt = p.text;
      warnings.push(...new Set([...d.warnings, ...p.warnings]));
    } catch (e) {
      if (e instanceof UnknownMentionsError) return fail(e.message);
      throw e;
    }
    const copy = await this.copyOf(args.profile, started.config.runner);
    if (!copy) return fail(missingOrInvalid(args.profile));
    // Pre-checks without a lock (spec §5.2 step 2): nothing is materialized for a refused spawn.
    const pre = await this.check(started, copy, this.d.db);
    if (!pre.ok) return pre;
    for (let attempt = 0; attempt < 5; attempt++) {
      const named = spawnHandle(args.profile, args.suffix, this.d.random);
      if (!named.ok) return fail(named.message);
      // As the system: a handle is taken whoever holds it (vis §8).
      if ((await principalsByHandles(this.d.db, [named.handle], SYSTEM)).size) continue;
      // The folder is named by the ref, which the id fixes before any row exists (spec §4.4); the principal is
      // created from this id only once nothing can refuse any more.
      const id = randomUUID();
      const ref = refOf(id);
      const made = await this.materialize({ id, ref }, named.handle, copy);
      if (made !== "ok") return made;
      const done = await this.insert(caller, id, named.handle, desc, prompt, copy, callId);
      if (done === "taken") continue;
      return done.ok && warnings.length ? { ...done, warnings } : done;
    }
    return fail(`Couldn't find a free name for ${args.profile}; try again.`);
  }

  /**
   * The copy a spawn of `name` writes, or null when the profile is missing, invalid or can't be copied. The child runs
   * on `runner`, its spawner's, whatever the profile names (runners spec §5.3), fixed from here on.
   */
  private async copyOf(name: string, runner: string): Promise<Copy | null> {
    try {
      const profile = await this.d.profiles.loadValid(name);
      const copy = readProfileCopy(profile, name);
      const files = copyFiles(copy, agentYamlText(copy.profileYaml, { runner }));
      const parsed = this.d.configs.parse(
        Object.fromEntries(Object.entries(files).map(([k, content]) => [k, { content }])) as Record<
          AgentConfigFile,
          { content: string | null }
        >,
      );
      if ("issues" in parsed) return null;
      return {
        profileName: name,
        profile,
        copy,
        files: Object.fromEntries(Object.entries(files).filter(([, c]) => c !== null)),
        credential: parsed.yaml.credential,
        bypass: parsed.yaml.permissionMode === "bypass",
      };
    } catch (err) {
      this.d.log.warn({ err, profile: name }, "reading a profile for a spawn failed");
      return null;
    }
  }

  /**
   * The spawn check (the credential, §9.4) against the harness of the running process (`started`), and bypass against
   * its runner. The profile's credential is read through `db` (the pool for the pre-check, the locked transaction for
   * the re-check).
   */
  private async check(started: Effective, copy: Copy, db: Exec): Promise<{ ok: true } | Refused> {
    const harness = harnessIdSchema.safeParse(copy.profile.doc.yaml.harness);
    if (!harness.success) return fail(missingOrInvalid(copy.profileName));
    // One check for the web and the server (spec §17.6): the credential (§9.4).
    const refused = spawnCheck({
      spawner: { harness: started.config.harness },
      profile: {
        name: copy.profileName,
        harness: harness.data,
        ...(copy.credential ? { credential: copy.credential } : {}),
      },
    });
    if (refused) return fail(agentText(refused));
    // The child runs on its spawner's runner (runners spec §5.3), so a bypass profile, or one whose harness has a
    // `localRisk` (a person's confirmation outside a sandbox), needs that runner sandboxed.
    if (!this.d.runners.get(started.config.runner)?.isolation.capabilities.sandboxed) {
      if (copy.bypass) return fail(bypassUnsandboxed(copy.profileName));
      if (HARNESSES[harness.data].localRisk)
        return fail(localRiskUnsandboxed(copy.profileName, HARNESSES[harness.data].label));
    }
    // The profile's credential must still exist, for the profile's harness: a scan only warns about a deleted one,
    // and the child would fail at its start. Judged again under the lock with the rest.
    const named = copy.credential;
    if (named !== undefined) {
      const [cred] = await db
        .select({ harness: schema.credentials.harness })
        .from(schema.credentials)
        .where(eq(schema.credentials.name, named));
      if (cred?.harness !== harness.data) return fail(missingOrInvalid(copy.profileName));
    }
    return { ok: true };
  }

  /**
   * S4's materialize under the agent's lock: its config (the copy, and the profile's trees on the drive), then the
   * check that its own skills resolve. A failure removes what this spawn made.
   */
  private async materialize(
    agent: ConfigAgent,
    handle: string,
    copy: Copy,
  ): Promise<"ok" | Refused> {
    const { workspace, configs } = this.d;
    const made = { config: false };
    try {
      await workspace.lock.run(agent.ref, async () => {
        await configs.create(agent, copy.files, copy.copy.fromProfile);
        made.config = true;
        await workspace.checkCreate(copy.profile.config.skills);
      });
      return "ok";
    } catch (err) {
      if (made.config) await this.discard(agent);
      if (err instanceof WorkspaceError || err instanceof FieldError) return fail(err.message);
      this.d.log.error({ err, agent: handle }, "materializing a spawned agent failed");
      return fail(`Setting up @${handle} failed; ask your manager to check the server log.`);
    }
  }

  /** §5.2 step 4: one transaction under the spawner's row lock; a failed re-check removes the folder. */
  private async insert(
    caller: AgentRecord,
    newId: string,
    handle: string,
    description: string,
    prompt: string,
    copy: Copy,
    callId: string | null,
  ): Promise<SpawnResult | "taken"> {
    const { db, store, router } = this.d;
    const at = new Date(this.now());
    type Done = {
      ok: true;
      child: AgentRecord;
      brief: PendingRow;
      peers: PendingRow[];
    };
    let out: Done | Refused | "taken";
    try {
      out = await db.transaction(async (tx): Promise<Done | Refused | "taken"> => {
        // Lock order (§5.7): the spawner's row first, FOR NO KEY UPDATE (never FOR UPDATE), then message rows. The
        // caller's own row, by the id its token proved: the system's read.
        const [spawner] = await agentRecords(tx, SYSTEM, eq(schema.agents.id, caller.id)).for(
          "no key update",
          { of: schema.agents },
        );
        if (this.d.closing()) return fail(SHUTTING_DOWN);
        if (!spawner) return fail(CANT_SPAWN);
        // Re-read `started` too: the process may have exited or restarted on another config during materialize.
        const started = this.d.runtimes.startedOf(spawner.id);
        if (!started) return notRunning(caller.handle);
        if (!maySpawn(spawner, started.config)) return fail(CANT_SPAWN);
        if (!started.config.maySpawn.includes(copy.profileName))
          return fail(cantSpawn(copy.profileName));
        const c = await this.check(started, copy, tx);
        if (!c.ok) return c;
        // Create the principal only once nothing can refuse any more: a refusal returns and commits, which would orphan it.
        const principal = await createPrincipal(tx, "agent", handle, () => newId).catch((e) => {
          if (e instanceof HandleTakenError) return null;
          throw e;
        });
        if (!principal) return "taken";
        const id = principal.id;
        const [inserted] = await tx
          .insert(schema.agents)
          .values({
            id,
            displayName: handle,
            description,
            kind: "ephemeral",
            reportsTo: spawner.id,
            lastActivityAt: at,
            createdAt: at,
          })
          .returning();
        if (!inserted) throw new Error("inserting the spawned agent returned no row");
        const child = { ...inserted, handle, ref: refOf(id) };
        const brief = await store.createMessage(
          {
            from: { agentId: spawner.id },
            toAgentId: id,
            recipientIds: [id],
            body: prompt,
            urgent: false,
            fromToolUseId: callId,
          },
          tx,
        );
        await store.append(
          id,
          null,
          {
            type: "spawned",
            by: await mentionOfPrincipal(tx, spawner.id),
            profile: copy.profileName,
          },
          tx,
        );
        const peers = await router.persistPeerEvents(
          tx,
          id,
          { kind: "spawned" },
          { managerId: null, peerIds: [] },
          { excludeManager: true },
        );
        return { ok: true, child, brief, peers };
      });
    } catch (err) {
      await this.discard({ id: newId, ref: refOf(newId) });
      this.d.log.error({ err, agent: handle }, "inserting a spawned agent failed");
      return fail(`Setting up @${handle} failed; ask your manager to check the server log.`);
    }
    if (out === "taken") {
      // The folder is named by this spawn's own ref, so it is ours whoever won the handle.
      await this.discard({ id: newId, ref: refOf(newId) });
      return out;
    }
    if (!out.ok) {
      await this.discard({ id: newId, ref: refOf(newId) });
      return out;
    }
    await syncAfterOrgChange(this.d.acl, this.d.log, out.child.id, { team: true });
    await this.d.publishPrincipal(out.child.id);
    // §5.2 step 5: the status before the hand-off; both hand-offs are enqueued after boot, never awaited.
    const status = await router.handOffBrief(out.brief, out.child);
    router.handOffRows(out.peers);
    return {
      ok: true,
      handle,
      mention: await store.agentMention(out.child.id),
      agentId: out.child.id,
      status,
    };
  }

  /** Best effort: the config was made by this spawn's materialize. */
  private async discard(agent: ConfigAgent): Promise<void> {
    const { ref } = agent;
    try {
      await this.d.workspace.lock.run(ref, async () => {
        await this.d.configs.discard(agent);
      });
    } catch (err) {
      this.d.log.error({ err, agent: ref }, "removing a refused spawn's folder failed");
    }
  }
}
