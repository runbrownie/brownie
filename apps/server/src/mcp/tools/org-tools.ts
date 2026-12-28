import {
  type Actor,
  type AgentConfigResponse,
  actsAsHuman,
  addSkillSourceToolSchema,
  addToProjectToolSchema,
  archiveAgentToolSchema,
  type CapabilityView,
  createAgentToolSchema,
  createKitToolSchema,
  createProfileToolSchema,
  createProjectToolSchema,
  deleteCredentialToolSchema,
  deleteKitToolSchema,
  deleteProfileToolSchema,
  deleteSecretToolSchema,
  getAgentToolSchema,
  getKitToolSchema,
  getProfileToolSchema,
  type IdentityChanges,
  LIBRARY_LIST_MAX,
  listLibraryToolSchema,
  namedProjectToolSchema,
  type Project,
  removeFromProjectToolSchema,
  removeSkillSourceToolSchema,
  renameSecretToolSchema,
  requestProjectDeletionArgsSchema,
  shortList,
  skillSourceAddBodySchema,
  skillSourcePreviewBodySchema,
  updateAgentToolSchema,
  updateProjectToolSchema,
  updateSkillSourceToolSchema,
  updateTeamSettingsToolSchema,
  writeAgentFileToolSchema,
  writeKitFileToolSchema,
  writeProfileFileToolSchema,
} from "@brownie/shared";
import { agentMentionOf } from "@brownie/shared/mentions";
import { z } from "zod";
import type { AgentService } from "../../agents/agent-service.ts";
import type { ConfigService } from "../../agents/config-service.ts";
import { OrgRefusedError } from "../../agents/errors.ts";
import type { EventBus } from "../../agents/event-bus.ts";
import type { OrgActionsPort } from "../../chief-of-staff/org-actions.ts";
import type { CredentialService } from "../../credentials/credential-service.ts";
import { ApiError } from "../../errors.ts";
import { FormRefusedError, type FormService } from "../../forms/form-service.ts";
import {
  DEFAULT_KIT,
  type KitCarriers,
  type KitIndex,
  kitInUseMessage,
} from "../../kits/kit-index.ts";
import { joinRepoPath } from "../../library/git-fetch.ts";
import type { LibraryIndex } from "../../library/library-index.ts";
import type { SourcesService } from "../../library/sources-service.ts";
import { inline } from "../../messaging/inline.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import type { AgentFacing } from "../../principals/principal-text.ts";
import type { Viewer } from "../../principals/viewer.ts";
import type { ProfileIndex } from "../../profiles/profile-index.ts";
import { agentNotFound } from "../../projects/project-errors.ts";
import type { ProjectService } from "../../projects/project-service.ts";
import type { RunnerRegistry } from "../../runners/registry.ts";
import type { SecretService } from "../../secrets/secret-service.ts";
import type { TeamSettings } from "../../settings/team-settings.ts";
import { assertKnownDefaultRunner, parseTeamSettingsPatch } from "../../settings/team-settings.ts";
import {
  callerOf,
  type McpServer,
  type ToolContext,
  type ToolRegistration,
  textResult,
} from "../server.ts";
import { HOST_WARNING, mentionsOf, projectView, projectWarnings } from "./list-projects.ts";
import { toolErrorOf } from "./org-errors.ts";

export type OrgToolDeps = {
  /** The caller as the viewer of every lookup (vis §4.2), built once for this request. */
  viewer: Viewer;
  loadAgent(id: string): Promise<AgentRecord | undefined>;
  /** The caller as an actor, read fresh (`agentActor`). */
  agentActor(id: string): Promise<AgentActor>;
  /** Mentions for the handles a result names and a renderer for the stored text it returns (spec §4.4). */
  facing(want: { handles?: readonly string[]; texts?: readonly string[] }): Promise<AgentFacing>;
  agents: AgentService;
  config: ConfigService;
  profiles: ProfileIndex;
  kits: KitIndex;
  library: LibraryIndex;
  sources: Pick<SourcesService, "preview" | "add" | "check" | "detailOf" | "update" | "remove">;
  credentials: CredentialService;
  secrets: SecretService;
  settings: Pick<TeamSettings, "get" | "update">;
  /** `update_team_settings` refuses a default runner this server doesn't have. */
  runners: Pick<RunnerRegistry, "get">;
  /** `update_team_settings` tells the browsers here. */
  bus: Pick<EventBus, "publishAll">;
  /** A refused write is recorded here (spec §6.2); the services record their own successes. */
  actions?: OrgActionsPort;
  projects: ProjectService;
  /** A Chief of Staff's requests to delete a project. */
  forms: Pick<FormService, "requestDeletion">;
  /** The agent at a ref, as the caller sees it. */
  agentByRef(ref: string): Promise<AgentRecord | undefined>;
  /** Where the drive is mounted on this agent's runner. */
  driveRootOf(agent: AgentRecord): Promise<string>;
};

type AgentActor = Extract<Actor, { kind: "agent" }>;

/** `warnings` in a result only when there is one, deduplicated. */
const warned = (...w: (string | undefined)[]) => {
  const all = [...new Set(w.filter((x): x is string => !!x))];
  return all.length ? { warnings: all } : {};
};
const matches = (query: string | undefined, ...texts: (string | undefined)[]) => {
  const q = query?.trim().toLowerCase();
  return !q || texts.some((t) => t?.toLowerCase().includes(q));
};
const settingsOf = (s: {
  name: string;
  warmWindowMinutes: number;
  loopGuardMessages: number;
  loopGuardWindowMinutes: number;
}) => ({
  name: s.name,
  warmWindowMinutes: s.warmWindowMinutes,
  loopGuardMessages: s.loopGuardMessages,
  loopGuardWindowMinutes: s.loopGuardWindowMinutes,
});
const shortPin = (commit: string | null | undefined) => (commit ? commit.slice(0, 7) : null);

/** A capability layer as an agent reads it: `kit:<name>` (the default kit is `kit:default`) or `agent` (its own files). */
type ViewSource = CapabilityView["kits"][number]["source"];
const sourceLabel = (s: ViewSource) =>
  s.kind === "own" ? "agent" : s.kind === "default" ? `kit:${DEFAULT_KIT}` : `kit:${s.name}`;
type EnvView = CapabilityView["env"][number]["value"];
const secretOf = (v: EnvView) =>
  v.kind === "secret" ? { key: v.key, display_name: v.displayName } : undefined;

/**
 * `get_agent`'s capability sources and collisions (plan Task 11), from the effective view: the kits in layer order,
 * then per effective env name, secret, MCP server and skill the layer it comes from. A collision is an entry
 * an earlier layer also set, with those layers oldest first. Names only: a literal env value or an MCP server's
 * command never appears, and a secret is its env name, key and display name, never its value.
 */
function capabilitySources(view: CapabilityView) {
  const byName = (entries: { key: string; source: ViewSource }[]) =>
    Object.fromEntries(entries.map((e) => [e.key, sourceLabel(e.source)]));
  const collided = (
    entries: { key: string; source: ViewSource; overridden: { source: ViewSource }[] }[],
  ) =>
    entries
      .filter((e) => e.overridden.length)
      .map((e) => ({
        name: e.key,
        source: sourceLabel(e.source),
        overridden: e.overridden.map((o) => ({ source: sourceLabel(o.source) })),
      }));
  const literal = view.env.filter((e) => e.value.kind === "literal");
  const secret = view.env.flatMap((e) => {
    const s = secretOf(e.value);
    return s
      ? [
          {
            entry: e,
            row: {
              env: e.key,
              ...s,
              source: sourceLabel(e.source),
              ...(e.missing ? { missing: e.missing } : {}),
            },
          },
        ]
      : [];
  });
  const overriddenEnv = (o: { source: ViewSource; value: EnvView }) => ({
    source: sourceLabel(o.source),
    ...secretOf(o.value),
  });
  return {
    sources: {
      kits: view.kits.map((k) => ({ name: k.name, ...(k.missing ? { missing: k.missing } : {}) })),
      env: byName(literal),
      secrets: secret.map((s) => s.row),
      mcp_servers: byName(view.mcpServers),
      skills: byName(view.skills),
    },
    collisions: {
      env: literal
        .filter((e) => e.overridden.length)
        .map((e) => ({
          name: e.key,
          source: sourceLabel(e.source),
          overridden: e.overridden.map(overriddenEnv),
        })),
      secrets: secret
        .filter((s) => s.entry.overridden.length)
        .map((s) => ({ ...s.row, overridden: s.entry.overridden.map(overriddenEnv) })),
      mcp_servers: collided(view.mcpServers),
      skills: collided(view.skills),
    },
  };
}

/**
 * `get_agent`'s `effective`: the run settings (`values`, null when a kit is missing or invalid) and their `sources`,
 * joined by the capability sources and `collisions`. Null only while the files don't parse.
 */
function effectiveOf(cfg: Pick<AgentConfigResponse, "effective" | "capabilities">) {
  if (!cfg.capabilities) return cfg.effective;
  const caps = capabilitySources(cfg.capabilities);
  return {
    values: cfg.effective?.values ?? null,
    sources: { ...cfg.effective?.sources, ...caps.sources },
    collisions: caps.collisions,
  };
}

/** The tools that work only for a Chief of Staff whose owner may act as a human (an enabled owner). */
const OWNER_GATED_TOOLS: ReadonlySet<string> = new Set([
  "get_team_settings",
  "update_team_settings",
  "delete_credential",
  "add_skill_source",
  "update_skill_source",
  "remove_skill_source",
  "rename_secret",
  "delete_secret",
  "create_project",
  "update_project",
  "add_to_project",
  "remove_from_project",
  "archive_project",
  "restore_project",
  "request_project_deletion",
]);

/** Said by every kit tool that can assign a secret. */
const KIT_SECRET_GRANT =
  "In kit.yaml, `secrets` is an `ENV: key` map (e.g. `secrets: { FIGMA_TOKEN: figma-bot-token }`), and assigning a secret in a kit grants its value to every agent that carries the kit (and every agent spawned from a profile that carries it).";

/**
 * `archive_agent` and `unarchive_agent` (B3 §8.1): the Chief of Staff's, and also those of sessions and of agents that
 * may have sessions (`archiveTools`). Who may archive what is the service's rule (proxy R4).
 */
function archiveToolDefs(d: { agents: AgentService; viewer: Viewer }) {
  return [
    {
      name: "archive_agent",
      description:
        "Archive an agent; a session may archive itself. Refused while it has reports; the refusal names them. Archiving an agent with sessions, or a session whose spawned agents work, needs confirm: true.",
      schema: archiveAgentToolSchema,
      run: async (
        { target, confirm }: z.infer<typeof archiveAgentToolSchema>,
        actor: AgentActor,
      ) => {
        const { ref, mention, warning } = await d.agents.agentOf(target, d.viewer);
        const a = await d.agents.archive(ref, actor, confirm ? { confirm } : {});
        return {
          handle: a.handle,
          mention,
          archived: true,
          ...warned(warning),
        };
      },
    },
    {
      name: "unarchive_agent",
      description:
        "Unarchive an agent. An agent can unarchive only its own sessions; a Chief of Staff can unarchive any agent except another Chief of Staff (humans only). Refused when its manager is archived (a session's parent must be restored first). A restored session wakes in its previous conversation and is told how long it was archived.",
      schema: getAgentToolSchema,
      run: async ({ target }: z.infer<typeof getAgentToolSchema>, actor: AgentActor) => {
        const { ref, mention, warning } = await d.agents.agentOf(target, d.viewer);
        const a = await d.agents.unarchive(ref, actor);
        return {
          handle: a.handle,
          mention,
          archived: false,
          ...warned(warning),
        };
      },
    },
  ] as const;
}

/**
 * B3 §8.1: `archive_agent` and `unarchive_agent` for a session and for an agent that may have sessions (not a Chief of Staff,
 * which has them in `orgTools`). The call-time check: the caller must still exist and be live.
 */
export function archiveTools(d: {
  viewer: Viewer;
  agents: AgentService;
  loadAgent(id: string): Promise<AgentRecord | undefined>;
  agentActor(id: string): Promise<AgentActor>;
  actions?: OrgActionsPort;
}): ToolRegistration[] {
  return archiveToolDefs(d).map((t) => ({
    register(server: McpServer) {
      server.registerTool(
        t.name,
        { description: t.description, inputSchema: t.schema as z.ZodType<unknown> },
        async (args: unknown, tctx: ToolContext) => {
          let actor: AgentActor | undefined;
          try {
            const row = await d.loadAgent(callerOf(tctx));
            if (!row || row.archivedAt || row.terminatedAt)
              throw new OrgRefusedError("You are archived; ask a human.");
            actor = await d.agentActor(row.id);
            // The SDK parsed `args` with `t.schema`.
            return textResult(await t.run(args as never, actor));
          } catch (err) {
            return toolErrorOf(
              err,
              actor ? { actor, tool: t.name, args, actions: d.actions } : undefined,
            );
          }
        },
      );
    },
  }));
}

/**
 * The org tools (I7 §7.1), registered only for a Chief of Staff caller. Results are one text block of compact
 * JSON. Every handler first re-reads the caller (the second gate), then calls the service the human route calls with
 * the agent `Actor`; a service refusal is the same sentence a human gets (`toolErrorOf`). No result holds a secret or
 * credential value or a host path: they return names, references and hashes only.
 */
export function orgTools(d: OrgToolDeps): ToolRegistration[] {
  /** The call-time check: the caller must still exist, be live and still be a Chief of Staff. */
  const actorOf = async (tctx: ToolContext): Promise<AgentActor> => {
    const row = await d.loadAgent(callerOf(tctx));
    if (!row || row.archivedAt || row.terminatedAt || !row.chiefOfStaff)
      throw new OrgRefusedError(
        row
          ? `@${row.handle} isn't a Chief of Staff any more.`
          : "You aren't a Chief of Staff any more.",
      );
    return d.agentActor(row.id);
  };
  const handler =
    <A>(name: string, fn: (args: A, actor: AgentActor) => Promise<unknown>) =>
    async (args: A, tctx: ToolContext) => {
      // Known once the call-time check passed: a refusal before it (no longer a Chief of Staff) records nothing.
      let actor: AgentActor | undefined;
      try {
        actor = await actorOf(tctx);
        const result = await fn(args, actor);
        // A sentence is answered as it is.
        return typeof result === "string"
          ? { content: [{ type: "text" as const, text: result }] }
          : textResult(result);
      } catch (err) {
        return toolErrorOf(
          err,
          actor ? { actor, tool: name, args, actions: d.actions } : undefined,
        );
      }
    };
  const tool = <S extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: S,
    run: (args: z.infer<S>, actor: AgentActor) => Promise<unknown>,
  ): ToolRegistration => ({
    register(server: McpServer) {
      // The SDK's overloads can't resolve a generic schema; its input type is `z.infer<S>`, which `handler` takes.
      server.registerTool(
        name,
        { description, inputSchema: inputSchema as z.ZodType<z.infer<S>> },
        handler(
          name,
          OWNER_GATED_TOOLS.has(name)
            ? async (args, actor) => {
                // A Chief of Staff whose owner is disabled is a plain agent actor: these tools are not for it.
                if (!actsAsHuman(actor))
                  throw new OrgRefusedError(`${name} isn't available to this agent.`);
                return run(args, actor);
              }
            : run,
        ),
      );
    },
  });
  const noArgs = z.object({});

  /** The caller as the Library's actor: its own viewer, so refusals hide what its owner can't see. */
  const whoOf = (actor: AgentActor) => ({
    id: actor.id,
    ref: actor.ref,
    handle: actor.handle,
    viewer: d.viewer,
  });
  /** A source as the caller reads it: no host path. */
  const sourceResult = (s: {
    id: string;
    kind: string;
    repo: string | null;
    state: string;
    skills: string[];
    pin: string | null;
  }) => ({
    id: s.id,
    kind: s.kind,
    ...(s.repo ? { repo: s.repo } : {}),
    state: s.state,
    skills: s.skills,
    ...(shortPin(s.pin) ? { pin: shortPin(s.pin) } : {}),
  });

  /** `err` as a project's refusal is said: a stored name it quotes is made one harmless line. */
  const oneLine = (err: unknown): unknown =>
    // The refusal of angle brackets has them in its own words, and quotes nothing.
    !(err instanceof ApiError) || err.code === "project_name_unlistable"
      ? err
      : new ApiError(err.status, err.code, inline(err.message), err.extra);

  /** Whether any of these projects has access from a Host runner. A failed read says no: the caller's change is made. */
  const anyHostAccess = async (ids: string[]): Promise<boolean> => {
    if (ids.length === 0) return false;
    try {
      const { projects } = await d.projects.list();
      return projects.some((p) => p.hostAccess && ids.includes(p.id));
    } catch {
      return false;
    }
  };

  /**
   * A project tool: what the answer's path needs is read before `run` changes anything, and a refusal that quotes a
   * stored name is made one harmless line.
   */
  const projectTool = <S extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: S,
    run: (
      args: z.infer<S>,
      actor: AgentActor,
    ) => Promise<{ project: Project; warnings?: string[] }>,
  ) =>
    tool(name, description, inputSchema, async (args, actor) => {
      const caller = await d.loadAgent(actor.id);
      if (!caller) throw new OrgRefusedError("You aren't a Chief of Staff any more.");
      const driveRoot = await d.driveRootOf(caller);
      try {
        const { project, warnings = [] } = await run(args, actor);
        return {
          ...projectView(project, driveRoot),
          agents: await mentionsOf(project, d.agentByRef),
          ...warned(...warnings, ...projectWarnings(project)),
        };
      } catch (err) {
        throw oneLine(err);
      }
    });

  /** The agents these arguments name. Each is resolved before anything is changed. */
  const namedAgents = async (targets: string[]) => {
    const found: { id: string; ref: string; handle: string; warning?: string }[] = [];
    for (const target of targets) {
      const { ref, handle, warning } = await d.agents.agentOf(target, d.viewer);
      const row = await d.agentByRef(ref);
      if (!row) throw agentNotFound();
      found.push({ id: row.id, ref, handle, warning });
    }
    return found;
  };

  return [
    projectTool(
      "create_project",
      "Create a project: a shared folder on the drive for the agents assigned to it, their sessions and spawned agents, and people. `agents` assigns them at once.",
      createProjectToolSchema,
      async ({ name, description, agents = [] }, actor) => {
        const picked = await namedAgents(agents);
        const { project, notAdded } = await d.projects.create(actor, {
          name,
          ...(description !== undefined ? { description } : {}),
          agentIds: picked.map((a) => a.id),
        });
        const missed = picked.filter((a) => notAdded.includes(a.ref));
        const handles = [...new Set(missed.map((a) => `@${a.handle}`))];
        return {
          project,
          warnings: [
            ...picked.flatMap((a) => a.warning ?? []),
            ...(handles.length
              ? [
                  `${inline(project.name)} was created, but ${shortList(handles)} couldn't be added. Add them in Project details.`,
                ]
              : []),
          ],
        };
      },
    ),
    projectTool(
      "update_project",
      "Rename a project or change its description. Its folder keeps its name.",
      updateProjectToolSchema,
      async ({ project, name, description }, actor) => {
        const { id } = await d.projects.byName(project);
        if (name === undefined && description === undefined)
          throw new ApiError(422, "project_no_change", "Give a new name or a new description.");
        return {
          project: await d.projects.update(actor, id, {
            ...(name !== undefined ? { name } : {}),
            ...(description !== undefined ? { description } : {}),
          }),
        };
      },
    ),
    projectTool(
      "add_to_project",
      "Assign agents to a project, so they can read and write its folder. Only persistent agents can be assigned.",
      addToProjectToolSchema,
      async ({ project, agents }, actor) => {
        const { id } = await d.projects.byName(project);
        const picked = await namedAgents(agents);
        return {
          project: await d.projects.addAgents(
            actor,
            id,
            picked.map((a) => a.id),
          ),
          warnings: picked.flatMap((a) => a.warning ?? []),
        };
      },
    ),
    projectTool(
      "remove_from_project",
      "Remove an agent from a project. Its access to the folder ends; what it wrote there stays.",
      removeFromProjectToolSchema,
      async ({ project, agent }, actor) => {
        const { id } = await d.projects.byName(project);
        const [picked] = await namedAgents([agent]);
        if (!picked) throw agentNotFound();
        return {
          project: await d.projects.removeAgent(actor, id, picked.id),
          warnings: picked.warning ? [picked.warning] : [],
        };
      },
    ),
    projectTool(
      "archive_project",
      "Archive a project: its agents and Chiefs of Staff can't open its files until it is restored. Nothing is deleted.",
      namedProjectToolSchema,
      async ({ project }, actor) => {
        const { id } = await d.projects.findByName(project);
        return { project: await d.projects.archive(actor, id) };
      },
    ),
    projectTool(
      "restore_project",
      "Restore an archived project: the same agents can open its files again.",
      namedProjectToolSchema,
      async ({ project }, actor) => {
        const { id } = await d.projects.findByName(project);
        return { project: await d.projects.restore(actor, id) };
      },
    ),
    tool(
      "request_project_deletion",
      "Ask your person to delete an archived project for good. They approve it from chat or the Inbox. You get a notice with the answer, and can keep working.",
      requestProjectDeletionArgsSchema,
      async ({ project, reason }, actor) => {
        const caller = await d.loadAgent(actor.id);
        if (!caller) throw new OrgRefusedError("You aren't a Chief of Staff any more.");
        let found: Project | undefined;
        try {
          found = await d.projects.archivedByName(project);
          const { id, addressee } = await d.forms.requestDeletion(caller, found, reason);
          return `Asked ${addressee} to delete the project ${inline(found.name)} (request ${id}). You get a notice with the answer; you can keep working.`;
        } catch (err) {
          if (err instanceof FormRefusedError) throw new OrgRefusedError(inline(err.message));
          // A caller can't delete, so it isn't told to.
          if (found && err instanceof ApiError && err.code === "project_partly_deleted")
            throw new OrgRefusedError(
              `${inline(found.name)} is partly deleted. Your person can finish it on the Projects page.`,
            );
          throw oneLine(err);
        }
      },
    ),
    tool(
      "list_profiles",
      "List the agent profiles: name, display name, description and whether it is valid.",
      noArgs,
      async () =>
        (await d.profiles.scan()).map((r) => ({
          name: r.name,
          display_name: r.config?.displayName ?? r.name,
          description: r.config?.description ?? "",
          valid: !r.issues.some((i) => i.severity === "error"),
        })),
    ),
    tool(
      "get_profile",
      "Read a profile: its four files (profile.yaml, settings.json, mcp.json, AGENTS.md) with their hashes (pass one back as base_hash to write_profile_file), its issues and its config (null while profile.yaml has errors), bundled skills included.",
      getProfileToolSchema,
      async ({ name }) => {
        const v = await d.profiles.orgView(name.trim());
        return { name: name.trim(), ...v };
      },
    ),
    tool(
      "create_profile",
      "Create a profile: a new scaffold, a copy of a profile (from) with its files and skills, or an agent's config saved as a profile (from_agent), without its credential and may_spawn. A copy of a local profile or agent on a harness that asks for an acknowledgement needs its risk id as acknowledged_risk, as a human would. The name can't be changed later; the description is one line. Returns its name and issues. Every human sees a toast.",
      createProfileToolSchema,
      async (a, actor) => {
        const b = {
          name: a.name,
          description: a.description,
          harness: a.harness,
          ...(a.display_name !== undefined ? { displayName: a.display_name } : {}),
        };
        // A copy of a local profile or agent is a new local profile: the human path's acknowledgement (spec §13.1).
        const risk =
          a.acknowledged_risk !== undefined ? { acknowledgedRisk: a.acknowledged_risk } : {};
        let issues: Awaited<ReturnType<ProfileIndex["create"]>>["issues"];
        let warning: string | undefined;
        if (a.from !== undefined)
          ({ issues } = await d.profiles.copyFrom({ ...b, ...risk, from: a.from.trim() }, actor));
        else if (a.from_agent !== undefined) {
          const agent = await d.agents.agentOf(a.from_agent, d.viewer);
          warning = agent.warning;
          ({ issues } = await d.profiles.fromAgent({ ...b, ...risk, agentRef: agent.ref }, actor));
        } else
          ({ issues } = await d.profiles.create(
            { ...b, ...(a.credential !== undefined ? { credential: a.credential } : {}) },
            actor,
          ));
        return { name: a.name, issues, ...warned(warning) };
      },
    ),
    tool(
      "write_profile_file",
      "Replace one of a profile's four files (profile.yaml, settings.json, mcp.json, AGENTS.md) with the whole new content. base_hash is the hash get_profile gave you for it; null only for a file that doesn't exist yet. While your owner is enabled a write is saved as a human's is, with its issues returned; with your owner disabled a write that causes an error is refused whole. While your owner is enabled you may also set the runtime (local included: a harness that asks for an acknowledgement to run locally needs its risk id as acknowledged_risk, as a human would), image, permission mode and the Browser setting; with your owner disabled, runtime, image, permission mode and the Browser setting are for humans. Editing a profile changes no agent created from it. In profile.yaml, `secrets` is an `ENV: key` map (e.g. `secrets: { GH_TOKEN: acme-bot-token }`), and assigning a secret grants its value to that agent. Returns the new hash and the profile's issues.",
      writeProfileFileToolSchema,
      async (a, actor) => {
        try {
          return await d.profiles.writeFile(
            a.name,
            a.file,
            a.content,
            a.base_hash,
            actor,
            a.acknowledged_risk,
          );
        } catch (err) {
          // A stale hash is a 409 for humans; the agent is told which file to re-read.
          if (err instanceof ApiError && err.code === "changed_on_disk")
            throw new OrgRefusedError(
              `${a.file} changed since you read it; call get_profile again.`,
            );
          throw err;
        }
      },
    ),
    tool(
      "delete_profile",
      "Delete a profile: its folder and everything in it. Refused while any agent (archived ones too) may spawn it; the refusal names them. Agents created from it keep their own copy.",
      deleteProfileToolSchema,
      async ({ name }, actor) => {
        await d.profiles.remove(name.trim(), actor);
        return { name: name.trim(), deleted: true };
      },
    ),
    tool(
      "list_kits",
      "List the kits: name, display name, description, whether it is valid, and how many agents (archived ones too) and profiles carry it. Every agent carries the default kit first.",
      noArgs,
      async () => {
        const rows = (await d.kits.scan()).sort(
          (x, y) =>
            Number(y.name === DEFAULT_KIT) - Number(x.name === DEFAULT_KIT) ||
            x.name.localeCompare(y.name),
        );
        const carriers = await d.kits.carriedByEach(
          rows.map((r) => r.name),
          d.viewer,
        );
        return Promise.all(
          rows.map(async (r) => {
            const c = carriers.get(r.name) as KitCarriers;
            return {
              name: r.name,
              display_name: r.config?.display_name ?? r.name,
              description: r.config?.description ?? "",
              valid: r.valid,
              carried_by: { agents: c.agents.length, profiles: c.profiles.length },
            };
          }),
        );
      },
    ),
    tool(
      "get_kit",
      "Read a kit: its two files (kit.yaml, mcp.json) with their hashes (pass one back as base_hash to write_kit_file; null for a file that doesn't exist), its issues, its config (null while kit.yaml has errors; secrets are ENV: key, never values), its bundled skills and who carries it.",
      getKitToolSchema,
      async ({ name }) => {
        const k = await d.kits.detail(name.trim(), d.viewer);
        const facing = await d.facing({ handles: k.carriers.agents.map((a) => a.handle) });
        return {
          name: k.name,
          display_name: k.displayName,
          description: k.description,
          valid: k.valid,
          files: Object.fromEntries(
            k.files.map((f) => [
              f.file,
              f.content !== null && f.hash !== null ? { content: f.content, hash: f.hash } : null,
            ]),
          ),
          issues: k.issues,
          config: k.config,
          bundled_skills: k.bundledSkills,
          carried_by: {
            agents: k.carriers.agents.map((a) => ({
              mention: facing.mention(a.handle),
              ...(a.archived ? { archived: true } : {}),
            })),
            profiles: k.carriers.profiles,
          },
        };
      },
    ),
    tool(
      "create_kit",
      `Create a kit: an empty kit.yaml with the display name and description given, or a copy of a kit (from) with its kit.yaml, mcp.json and skills. The name can't be changed later and there is no rename; the description is one line. An agent carries a kit once its agent.yaml (or its profile's profile.yaml) lists it under kits. ${KIT_SECRET_GRANT} Returns its name and issues.`,
      createKitToolSchema,
      async (a, actor) => {
        const { issues } = await d.kits.create(
          {
            name: a.name.trim(),
            ...(a.display_name !== undefined ? { displayName: a.display_name } : {}),
            ...(a.description !== undefined ? { description: a.description } : {}),
            ...(a.from !== undefined ? { from: a.from.trim() } : {}),
          },
          actor,
        );
        return { name: a.name.trim(), issues };
      },
    ),
    tool(
      "write_kit_file",
      `Replace one of a kit's two files (kit.yaml, mcp.json) with the whole new content. base_hash is the hash get_kit gave you for it; null only for a file that doesn't exist yet. A write that causes an error is refused whole. A kit carried by an agent or profile on a Host runner (every agent carries default) is for humans, unless your owner is enabled and you act with their powers. The change reaches every agent carrying the kit: they restart when idle. ${KIT_SECRET_GRANT} Returns the new hash and the kit's issues.`,
      writeKitFileToolSchema,
      async (a, actor) => {
        try {
          return await d.kits.writeFile(a.name.trim(), a.file, a.content, a.base_hash, actor);
        } catch (err) {
          // A stale hash is a 409 for humans; the agent is told which file to re-read.
          if (err instanceof ApiError && err.code === "changed_on_disk")
            throw new OrgRefusedError(`${a.file} changed since you read it; call get_kit again.`);
          throw err;
        }
      },
    ),
    tool(
      "delete_kit",
      "Delete a kit: its folder and everything in it. The default kit can't be deleted. Refused while any agent (archived ones too) or profile carries it; the refusal names them.",
      deleteKitToolSchema,
      async ({ name }, actor) => {
        try {
          await d.kits.remove(name.trim(), actor);
        } catch (err) {
          if (err instanceof ApiError && err.code === "kit_in_use") {
            const agents = (err.extra.agents ?? []) as { handle: string; archived: boolean }[];
            const profiles = (err.extra.profiles ?? []) as string[];
            // A carrier the caller can't see comes as its owner's label (vis §8): plain text, no mention.
            const chiefs = (err.extra.chiefsOfStaff ?? []) as string[];
            const facing = await d.facing({ handles: agents.map((x) => x.handle) });
            const who = [
              ...agents.map((x) => `${facing.mention(x.handle)}${x.archived ? " (archived)" : ""}`),
              ...chiefs,
              ...profiles.map((p) => `profile ${p}`),
            ];
            throw new OrgRefusedError(
              `${kitInUseMessage(name.trim())} Carried by: ${who.join(", ")}.`,
            );
          }
          throw err;
        }
        return { name: name.trim(), deleted: true };
      },
    ),
    tool(
      "get_agent",
      "Read an agent: its identity and manager, its four config files (agent.yaml, settings.json, mcp.json, persona.md) each with its hash (pass it back as base_hash to write_agent_file), its effective run settings with where each comes from (agent or default), where each effective capability comes from (sources: the kits in order, then each env name, secret, MCP server and skill with its layer, kit:<name> or agent) and its collisions (a capability an earlier layer also set, with the layers it overrides; names only), its own secrets (the `secrets:` of its own agent.yaml: each env name with its secret key and that secret's display name, null when no such secret exists yet; a kit's secrets are under effective.sources.secrets), and the issues in its files. References, never secret or credential values.",
      getAgentToolSchema,
      async ({ target }) => {
        const { ref, mention, warning } = await d.agents.agentOf(target, d.viewer);
        const [a, { config: cfg, secrets: secretMap }, known] = await Promise.all([
          d.agents.summary(ref, d.viewer),
          d.config.getConfigAndSecrets(ref, d.viewer),
          d.secrets.list(d.viewer),
        ]);
        // The agent's own agent.yaml `secrets:` only; the effective ones, kits' included, are `effective.sources.secrets`.
        // A key with no row (not created yet) has a null display name: the key is never echoed as a label.
        const labels = new Map(known.map((s) => [s.key, s.displayName]));
        const secrets = Object.entries(secretMap)
          .sort(([x], [y]) => x.localeCompare(y))
          .map(([env, key]) => ({ env, key, display_name: labels.get(key) ?? null }));
        const facing = await d.facing({ texts: [a.description] });
        return {
          handle: a.handle,
          mention,
          display_name: a.displayName,
          description: facing.render(a.description),
          kind: a.kind,
          reports_to: agentMentionOf(a.reportsTo),
          status: a.status,
          archived: a.archivedAt !== null,
          files: cfg.files,
          effective: effectiveOf(cfg),
          secrets,
          issues: cfg.issues,
          ...warned(warning),
        };
      },
    ),
    tool(
      "create_agent",
      "Create a persistent agent. Only handle and harness are required; reports_to defaults to your owner; the credential is optional when the team has exactly one. Pass profile to copy one in. Pass runner (a runner's name) to choose where it runs; left out, it runs on the team's default runner (or the profile's). A Host runner means full access to that machine and needs a person's confirmation; ask your owner first before using one. When the runner is a Host runner and the harness asks for an acknowledgement, pass its risk id as acknowledged_risk, as a human would. Pass projects (their names) to add it to projects, as add_to_project does.",
      createAgentToolSchema,
      async (a, actor) => {
        const asked = a.projects ?? [];
        // As `add_to_project`: assigning is for a Chief of Staff whose owner is enabled. Before anything is read.
        if (asked.length > 0 && !actsAsHuman(actor))
          throw new OrgRefusedError("create_agent with projects isn't available to this agent.");
        const to: { id: string; name: string }[] = [];
        for (const name of asked) {
          const { id, name: stored } = await d.projects.byName(name).catch((err) => {
            throw oneLine(err);
          });
          if (!to.some((p) => p.id === id)) to.push({ id, name: stored });
        }
        const handle = a.handle.trim().replace(/^@/, "");
        // Left out, the new agent reports to the Chief of Staff's owner.
        const manager: { handle: string; warning?: string } =
          a.reports_to !== undefined
            ? await d.agents.managerHandleOf(a.reports_to, d.viewer)
            : { handle: await d.agents.ownerHandleOf(actor) };
        const mentionWarnings: string[] = [];
        const created = await d.agents.create(
          {
            ...(a.profile !== undefined ? { profile: a.profile.trim() } : {}),
            handle,
            harness: a.harness,
            ...(a.display_name !== undefined ? { displayName: a.display_name } : {}),
            ...(a.description !== undefined ? { description: a.description } : {}),
            reportsTo: manager.handle,
            ...(a.credential !== undefined ? { credential: a.credential.trim() } : {}),
            ...(a.kits ? { kits: a.kits } : {}),
            ...(a.may_spawn ? { maySpawn: a.may_spawn } : {}),
            ...(a.runner !== undefined ? { runner: a.runner.trim() } : {}),
            // The human path's acknowledgement, as given: judged by the harness's own localRisk (spec §13.1).
            ...(a.acknowledged_risk !== undefined ? { acknowledgedRisk: a.acknowledged_risk } : {}),
          },
          actor,
          mentionWarnings,
        );
        const notAdded = await d.projects.addCreatedAgent(
          actor,
          () => d.agentByRef(created.ref),
          to,
        );
        const mention = (await d.facing({ handles: [handle] })).mention(handle);
        const added = to.filter((p) => !notAdded.some((n) => n.id === p.id));
        const missed = shortList(notAdded.map((p) => inline(p.name)));
        const onHost = await anyHostAccess(added.map((p) => p.id));
        return {
          handle,
          mention,
          status: "created",
          note: `${mention} is created and starts when it gets its first message.`,
          ...(to.length > 0 ? { projects: added.map((p) => inline(p.name)) } : {}),
          ...warned(
            manager.warning,
            ...mentionWarnings,
            notAdded.length > 0
              ? `@${handle} was created, but couldn't be added to ${missed}. Add it with add_to_project.`
              : undefined,
            onHost ? HOST_WARNING : undefined,
          ),
        };
      },
    ),
    tool(
      "update_agent",
      "Change an agent's display name, description or manager. A field you leave out is unchanged. Its configuration is changed with write_agent_file. The result's restart is a hint that a restart was requested, not a guarantee (an errored or hibernated agent does not restart).",
      updateAgentToolSchema,
      async (a, actor) => {
        const { ref, handle, mention, warning } = await d.agents.agentOf(a.target, d.viewer);
        const manager =
          a.reports_to !== undefined
            ? await d.agents.managerHandleOf(a.reports_to, d.viewer)
            : undefined;
        const before = await d.agents.summary(ref, d.viewer);
        const patch: IdentityChanges = {
          ...(a.display_name !== undefined ? { displayName: a.display_name } : {}),
          ...(a.description !== undefined ? { description: a.description } : {}),
          ...(manager ? { reportsTo: manager.handle } : {}),
        };
        const mentionWarnings: string[] = [];
        // The one configure save Configure uses: the same checks, the same restart set.
        const r = await d.config.configureIdentity(ref, patch, actor, mentionWarnings);
        const after = r.agent;
        const changed: string[] = [
          ...(after.displayName !== before.displayName ? ["display_name"] : []),
          ...(after.description !== before.description ? ["description"] : []),
          ...(after.reportsTo.handle !== before.reportsTo.handle ? ["reports_to"] : []),
        ];
        const restart = r.restart.self && !before.archivedAt && before.status !== "hibernated";
        return {
          handle,
          mention,
          changed,
          restart,
          ...warned(warning, manager?.warning, ...mentionWarnings),
        };
      },
    ),
    tool(
      "write_agent_file",
      "Replace one of an agent's config files (agent.yaml, settings.json, mcp.json, persona.md) with the whole new content: the only way to change its configuration, may_spawn included. base_hash is the hash get_agent gave you for that file; null only for a file that doesn't exist yet. The file is validated first and a write with an error is refused whole; while your owner is enabled you have a human's powers over the frozen fields: you may change another agent's runtime (local only while the server allows it, and a local agent is for you to ask first about; a harness that asks for an acknowledgement to run locally needs its risk id as acknowledged_risk, as a human would; your own runtime is built in), image and permission mode, the Browser setting (`browser`), tier-2 env and secret names, and remove deny and ask rules; with your owner disabled you can add deny and ask rules but not remove them, and the runtime and the other frozen fields are for humans. In agent.yaml, `secrets` is an `ENV: key` map (e.g. `secrets: { GH_TOKEN: acme-bot-token }`), and assigning a secret grants its value to that agent. Returns the new hash, the change lines and whether a restart (when idle) was requested.",
      writeAgentFileToolSchema,
      async (a, actor) => {
        const { ref, warning } = await d.agents.agentOf(a.target, d.viewer);
        const r = await d.config.save(
          ref,
          { [a.file]: { content: a.content, baseHash: a.base_hash } },
          actor,
          a.acknowledged_risk !== undefined ? { acknowledgedRisk: a.acknowledged_risk } : {},
        );
        return {
          hash: r.files[a.file].hash,
          changes: r.changes,
          restart: r.restartChecked,
          ...warned(warning),
        };
      },
    ),
    ...archiveToolDefs({ agents: d.agents, viewer: d.viewer }).map((t) =>
      tool(t.name, t.description, t.schema, t.run),
    ),
    tool(
      "list_library",
      "List the Library's skills: name, description, source (host, folder, github, profile:<name> or kit:<name>), pin and state; a skill from a skill source carries its source_id, which update_skill_source and remove_skill_source take. A GitHub skill also carries where it comes from: repo (owner/name), branch, and path (the skill's folder in the repo). Narrow with query.",
      listLibraryToolSchema,
      async ({ query }) => {
        const groups = await d.library.skills(d.viewer);
        const skills = groups.flatMap((g) => {
          const source =
            g.kind === "host"
              ? "host"
              : g.kind === "source"
                ? g.source.kind
                : g.kind === "profile"
                  ? `profile:${g.profile}`
                  : g.kind === "kit"
                    ? `kit:${g.kit}`
                    : "unknown";
          const pin = g.kind === "source" ? shortPin(g.source.pin) : null;
          const sourceId = g.kind === "source" ? g.source.id : null;
          // Where a GitHub skill comes from; a folder source's host path stays hidden from agents.
          const gh = g.kind === "source" && g.source.kind === "github" ? g.source : null;
          const where = (name: string) =>
            gh
              ? {
                  ...(gh.repo ? { repo: gh.repo } : {}),
                  ...(gh.branch ? { branch: gh.branch } : {}),
                  ...(gh.oneSkill !== null
                    ? {
                        path: gh.oneSkill
                          ? (gh.subpath ?? "")
                          : joinRepoPath(gh.subpath ?? "", name),
                      }
                    : {}),
                }
              : {};
          return g.skills
            .filter((s) => matches(query, s.name, s.description))
            .map((s) => ({
              name: s.name,
              description: s.description,
              source,
              ...(pin ? { pin } : {}),
              ...(sourceId ? { source_id: sourceId } : {}),
              ...where(s.name),
              state: s.state,
            }));
        });
        const more = skills.length > LIBRARY_LIST_MAX;
        return {
          skills: skills.slice(0, LIBRARY_LIST_MAX),
          ...(more
            ? {
                more: true,
                note: `Showing the first ${LIBRARY_LIST_MAX} of a list; narrow query.`,
              }
            : {}),
        };
      },
    ),
    tool(
      "get_team_settings",
      "Read the team settings: name, warmWindowMinutes, loopGuardMessages and loopGuardWindowMinutes.",
      noArgs,
      async () => settingsOf(d.settings.get()),
    ),
    tool(
      "update_team_settings",
      "Change team settings; keys you leave out stay as they are. A value out of range is refused with its range. Returns all the settings.",
      updateTeamSettingsToolSchema,
      async ({ patch }, actor) => {
        const values = parseTeamSettingsPatch(patch);
        if (Object.keys(values).length === 0) return settingsOf(d.settings.get());
        assertKnownDefaultRunner(values, d.runners);
        const { after } = await d.settings.update(values, actor.id, actor);
        d.bus.publishAll({ type: "settings_changed" });
        return settingsOf({ ...d.settings.get(), ...after });
      },
    ),
    tool(
      "delete_credential",
      "Delete a credential. Refused while an agent or a profile uses it; the refusal says which. Never returns its value.",
      deleteCredentialToolSchema,
      async ({ name }, actor) => {
        await d.credentials.remove(name.trim(), d.viewer, actor);
        return { name: name.trim(), deleted: true };
      },
    ),
    tool(
      "add_skill_source",
      "Add a Library skill source and take the skills you name from it: a folder on the host (kind folder, path) or a GitHub repo (kind github, repo, optionally subpath and branch; its preview is made for you). Its skills then appear in list_library. A name another source or the host already has is refused. Returns the source's id, its state (a GitHub source may still be adding) and its skills; the path is never returned.",
      addSkillSourceToolSchema,
      async (a, actor) => {
        const who = whoOf(actor);
        const judged = (r: { success: boolean; error?: z.ZodError }) => {
          if (!r.success) throw new OrgRefusedError(r.error?.issues[0]?.message ?? "Not valid.");
        };
        let body: ReturnType<typeof skillSourceAddBodySchema.parse>;
        if (a.kind === "folder") {
          const r = skillSourceAddBodySchema.safeParse({
            kind: "folder",
            path: a.path ?? "",
            skills: a.skills,
          });
          judged(r);
          body = r.data as typeof body;
        } else {
          const p = skillSourcePreviewBodySchema.safeParse({
            kind: "github",
            repo: a.repo ?? "",
            ...(a.subpath !== undefined ? { subpath: a.subpath } : {}),
            ...(a.branch !== undefined ? { branch: a.branch } : {}),
          });
          judged(p);
          const preview = await d.sources.preview(p.data as never, who);
          const r = skillSourceAddBodySchema.safeParse({
            kind: "github",
            previewId: preview.previewId ?? "",
            skills: a.skills,
          });
          judged(r);
          body = r.data as typeof body;
        }
        const { source } = await d.sources.add(body, who, actor);
        return sourceResult(source);
      },
    ),
    tool(
      "update_skill_source",
      "Move a GitHub skill source to the newer commit its check found (it checks first when none is pending). Refused with the Library page's sentence when there is no newer commit, or when the update would drop a skill something uses. Returns the source.",
      updateSkillSourceToolSchema,
      async ({ id }, actor) => {
        const who = whoOf(actor);
        let detail = await d.sources.detailOf(id.trim(), d.viewer);
        if (detail.kind === "github" && !detail.updateCommit)
          detail = await d.sources.check(id.trim(), d.viewer);
        // With nothing pending the service refuses with its own "no update" sentence.
        const done = await d.sources.update(id.trim(), detail.updateCommit ?? "", who, actor);
        return sourceResult(done);
      },
    ),
    tool(
      "remove_skill_source",
      "Remove a skill source and the skills it carries from the Library. Refused while a carried skill is in use; the refusal names the users (a Chief of Staff you can't see, only by its owner's label). The source can be restored for a while by a human.",
      removeSkillSourceToolSchema,
      async ({ id }, actor) => {
        const r = await d.sources.remove(id.trim(), d.viewer, actor);
        return { id: id.trim(), removed: true, undo_until: r.undoUntil };
      },
    ),
    tool(
      "rename_secret",
      "Change a secret's display name. Its key is permanent and its value is untouched, so nobody restarts. No tool sets or replaces a secret's value: a human does that, or you ask with a form.",
      renameSecretToolSchema,
      async ({ key, display_name }, actor) => {
        const s = await d.secrets.setDisplayName(key.trim(), display_name, d.viewer, actor);
        return { key: s.key, display_name: s.displayName };
      },
    ),
    tool(
      "delete_secret",
      "Delete a secret by key. Every agent that uses it (a Chief of Staff included) loses the value and restarts. Returns the key only.",
      deleteSecretToolSchema,
      async ({ key }, actor) => {
        await d.secrets.remove(key.trim(), actor);
        return { key: key.trim(), deleted: true };
      },
    ),
    tool(
      "list_org_resources",
      "List the credentials (name and kind), secrets (display_name, key, and used_by: how many kits, profiles and agents use it) you can give an agent, by name. Never values.",
      noArgs,
      async () => {
        const [credentials, secrets] = await Promise.all([
          d.credentials.listUsable(d.viewer),
          d.secrets.list(d.viewer),
        ]);
        return {
          credentials: credentials.map((c) => ({ name: c.name, kind: c.kind })),
          secrets: secrets.map((s) => ({
            display_name: s.displayName,
            key: s.key,
            used_by: s.usedBy.kits.length + s.usedBy.profiles.length + s.usedBy.agents.length,
          })),
        };
      },
    ),
  ];
}
