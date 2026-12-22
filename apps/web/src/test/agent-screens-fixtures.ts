import type {
  AgentSummary,
  ProfileConfig,
  RunnerList,
  RunnerView,
  SecretSummary,
  TeamSettingsDto,
} from "@brownie/shared";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import {
  agentSummary,
  allCapabilities,
  dockerRunner,
  hostRunner,
  runnersBody,
} from "@/test/session-fixtures";

export { agentSummary };

export const credential = (
  name = "work",
  kind: "oauth_token" | "api_key" = "oauth_token",
  harness: "claude" | "codex" = "claude",
) => ({
  name,
  harness,
  kind,
  lastVerifiedAt: "2026-11-19T08:00:00.000Z",
  lastError: null,
  expiresAt: null,
  rejected: false,
  usedBy: [],
  archivedUsedBy: [],
  profilesUsing: 0,
  createdBy: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  rateLimit: null,
});

/** `GET /api/harnesses/claude/models`: the Claude adapter's list, shortened. */
export const claudeModelsBody = { models: ["opus", "sonnet", "haiku"].map((id) => ({ id })) };

/** `GET /api/harnesses` with Claude Code installed (the only harness there is). */
export const harnessesBody = {
  harnesses: [
    {
      id: "claude" as const,
      label: "Claude Code",
      installed: true,
      harnessCapabilities: allCapabilities,
      credentialKinds: ["oauth_token" as const, "api_key" as const],
    },
  ],
};

/** `GET /api/harnesses` with Claude Code and Codex installed (Codex runs locally only after the acknowledgement). */
export const harnessesBothBody = {
  harnesses: [
    ...harnessesBody.harnesses,
    {
      id: "codex" as const,
      label: "Codex",
      installed: true,
      harnessCapabilities: { ...allCapabilities, slashCommands: false },
      credentialKinds: ["api_key" as const],
      localRisk: "codex-local",
    },
  ],
};

export const project = (name: string, hostPath = `/src/${name}`) => ({
  name,
  hostPath,
  grantedTo: [],
  archivedGrantedTo: [],
});

export const profileSummary = (name: string, errors = 0) => ({
  name,
  displayName: name,
  description: `The ${name} role.`,
  runner: hostRunner as RunnerView | undefined,
  harness: "claude" as "claude" | "codex",
  model: undefined as string | undefined,
  effort: undefined as string | undefined,
  image: undefined as string | undefined,
  errors,
  warnings: 0,
  spawnableBy: 0,
  secretEnvNames: [] as string[],
  credential: undefined as string | undefined,
});

/** A Codex profile: its own harness, Docker, the Codex key's harness. */
export const codexProfileSummary = (name = "codexer") => ({
  ...profileSummary(name),
  harness: "codex" as const,
  runner: dockerRunner as RunnerView | undefined,
});

export const profileConfig = (over: Partial<ProfileConfig> = {}): ProfileConfig => ({
  displayName: "Team Lead",
  description: "Leads the team",
  harness: "claude",
  runner: "this-machine-host",
  permissionMode: "auto",
  skills: [],
  kits: [],
  secrets: {},
  env: {},
  ...over,
});

export const profileDetail = (
  config: ProfileConfig | undefined,
  issues: unknown[] = [],
  name = "lead",
) => ({
  profile: {
    name,
    path: `/h/of/profiles/${name}`,
    config,
    files: [],
    issues,
    spawnableBy: [],
    avatar: { version: null, tooLarge: false },
  },
});

export interface World {
  agents?: AgentSummary[];
  archived?: AgentSummary[];
  credentials?: ReturnType<typeof credential>[];
  profiles?: ReturnType<typeof profileSummary>[];
  details?: Record<string, ReturnType<typeof profileDetail>>;
  projects?: ReturnType<typeof project>[];
  secrets?: SecretSummary[];
  users?: unknown[];
  /** Deleted sessions the principals cache still names (B4 Q117): the stored name as handle, flagged `deleted`. */
  deleted?: { ref: string; name: string }[];
  /** Team settings over `teamSettings()`. */
  team?: Partial<TeamSettingsDto>;
  /** `GET /api/runners`; both this-machine runners ready by default. */
  runners?: RunnerList;
  extra?: Record<string, Handler>;
}

export const teamSettings = (o: Partial<TeamSettingsDto> = {}): TeamSettingsDto => ({
  name: "",
  warmWindowMinutes: 60,
  loopGuardMessages: 10,
  loopGuardWindowMinutes: 10,
  updatedAt: null,
  updatedBy: null,
  ...o,
});

/** A ready world: one credential, one valid profile `lead`, two projects. */
export function mockWorld(w: World = {}): MockApi {
  const agents = w.agents ?? [];
  const routes: Record<string, Handler> = {
    "GET /api/agents?ended=exclude": () => json({ agents, running: { count: 0 } }),
    "GET /api/agents?ended=only": () => json({ agents: w.archived ?? [], running: { count: 0 } }),
    "GET /api/harnesses": () => json(harnessesBody),
    "GET /api/credentials": () => json({ credentials: w.credentials ?? [credential()] }),
    "GET /api/profiles": () =>
      json({ dir: "/h/of/profiles", profiles: w.profiles ?? [profileSummary("lead")] }),
    "GET /api/projects": () => json({ projects: w.projects ?? [project("app"), project("docs")] }),
    "GET /api/secrets": () => json({ secrets: w.secrets ?? [] }),
    "GET /api/users": () => json({ users: w.users ?? [] }),
    "GET /api/settings/team": () => json(teamSettings(w.team)),
    "GET /api/runners": () => json(w.runners ?? runnersBody()),
    // The principals cache names everyone the lists do.
    "GET /api/principals": () =>
      json({
        principals: [
          ...[...agents, ...(w.archived ?? [])].map((a) => ({
            id: a.ref,
            ref: a.ref,
            kind: "agent" as const,
            handle: a.handle,
            name: a.displayName,
            state: a.archivedAt ? ("archived" as const) : ("live" as const),
            avatar: null,
          })),
          ...(
            (w.users ?? []) as {
              ref: string;
              handle: string;
              name: string;
              disabledAt: string | null;
            }[]
          ).map((u) => ({
            id: u.ref,
            ref: u.ref,
            kind: "human" as const,
            handle: u.handle,
            name: u.name,
            state: u.disabledAt ? ("disabled" as const) : ("live" as const),
            avatar: null,
          })),
          ...(w.deleted ?? []).map((d) => ({
            id: d.ref,
            ref: d.ref,
            kind: "agent" as const,
            handle: d.name,
            name: d.name,
            state: "archived" as const,
            avatar: null,
            deleted: true as const,
          })),
        ],
      }),
  };
  const details = w.details ?? { lead: profileDetail(profileConfig()) };
  for (const [name, d] of Object.entries(details))
    routes[`GET /api/profiles/${name}`] = () => json(d);
  for (const a of [...agents, ...(w.archived ?? [])]) {
    routes[`GET /api/agents/${a.ref}`] = () => json({ agent: a, queue: [], lastSeq: 0 });
  }
  return mockApi({ ...routes, ...w.extra });
}
