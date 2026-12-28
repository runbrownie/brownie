import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import {
  type HarnessId,
  harnessIdSchema,
  runnerLabel,
  type SysboxSupport,
  THIS_MACHINE_DOCKER,
  THIS_MACHINE_HOST,
  type UnsupportedReason,
} from "@brownie/shared";
import websocket from "@fastify/websocket";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type postgres from "postgres";
import { AgentService } from "./agents/agent-service.ts";
import { ChatStore } from "./agents/chat-store.ts";
import { ConfigChanges, dbConfigChangeAgents } from "./agents/config-changes.ts";
import { ConfigReadModel } from "./agents/config-read-model.ts";
import { ConfigResolver } from "./agents/config-resolver.ts";
import { ConfigService } from "./agents/config-service.ts";
import { AgentConfigStore } from "./agents/config-store.ts";
import { EventBus } from "./agents/event-bus.ts";
import { EventStore } from "./agents/event-store.ts";
import { PolicyInputs } from "./agents/policy-inputs.ts";
import { AgentRuntimes } from "./agents/runtimes.ts";
import { createPrepareStart } from "./agents/start.ts";
import { ownerRef, workspaceOwner } from "./agents/workspace-owner.ts";
import { type Auth, createAuth } from "./auth/auth.ts";
import type { PasswordHasher } from "./auth/options.ts";
import { clientOrigins } from "./auth/origins.ts";
import { authScope } from "./auth/scope.ts";
import { BrowserManager } from "./browser/manager.ts";
import { closeBrowsersForShutdown, reconcileBrowsers } from "./browser/reconcile.ts";
import { BrowserRelay } from "./browser/relay.ts";
import { hostBrowsersNetwork, hostRunnerBrowser } from "./browser/runner-browser.ts";
import { ChiefOfStaffService } from "./chief-of-staff/chief-of-staff-service.ts";
import { dbHiddenCarriers, dbSecretNames } from "./chief-of-staff/config-actions.ts";
import { OrgActions } from "./chief-of-staff/org-actions.ts";
import type { Config } from "./config.ts";
import { ConfigDocuments } from "./config-docs/documents.ts";
import { ChatgptRefresh } from "./credentials/chatgpt-refresh.ts";
import { CredentialService } from "./credentials/credential-service.ts";
import { ExpiryCheck } from "./credentials/expiry-check.ts";
import { SignInAttempts } from "./credentials/sign-in/attempts.ts";
import { probePython, startSetupTokenPty, sweepStaleDirs } from "./credentials/sign-in/host-pty.ts";
import { runSetupToken } from "./credentials/sign-in/setup-token.ts";
import { SignInLost } from "./credentials/sign-in-lost.ts";
import { Vault } from "./crypto/vault.ts";
import { type AccountCarrier, accountCarriers } from "./drive/account-carriers.ts";
import { ACL_TIMEOUT_MS, AclSync, type SkillCarrier } from "./drive/acl-sync.ts";
import { type DriveClient, httpDriveClient, noAnswer } from "./drive/client.ts";
import { checkDriveIssuer, checkDriveVersion, driveIssuer } from "./drive/issuer.ts";
import { MOUNT_IMAGE } from "./drive/mount-config.ts";
import { DrivePrepare } from "./drive/prepare.ts";
import { answeredReads, skillCarriers } from "./drive/skill-carriers.ts";
import { DriveTokens } from "./drive/tokens.ts";
import { Workspace } from "./drive/workspace.ts";
import { registerErrorHandlers } from "./errors.ts";
import { FormService } from "./forms/form-service.ts";
import { agyCustomizationMessage } from "./harnesses/antigravity/repo-check.ts";
import { AgyAccounts } from "./harnesses/antigravity/sign-in/accounts.ts";
import { AgyLogin } from "./harnesses/antigravity/sign-in/login.ts";
import { startAgyLoginPty } from "./harnesses/antigravity/sign-in/pty.ts";
import {
  agyStatusCheck,
  containerAgyStatusRun,
  hostAgyStatusRun,
} from "./harnesses/antigravity/sign-in/status.ts";
import { chatgptModels } from "./harnesses/codex/models.ts";
import { ChatgptAccounts } from "./harnesses/codex/sign-in/accounts.ts";
import { CodexDeviceLogin } from "./harnesses/codex/sign-in/device-login.ts";
import { readAuthFile } from "./harnesses/codex/sign-in/read-auth.ts";
import {
  containerCodexCaller,
  hostCodexCaller,
  refreshRunnerOf,
} from "./harnesses/codex/sign-in/refresh-run.ts";
import { buildHarnessRegistry } from "./harnesses/index.ts";
import { sweepThrowaways } from "./harnesses/throwaway.ts";
import type {
  AgyCustomizationKind,
  HarnessOverrides,
  HarnessRegistry,
  ImageLabels,
} from "./harnesses/types.ts";
import { corsHook } from "./http/cors.ts";
import { InboxStore } from "./inbox/inbox-store.ts";
import { KitIndex } from "./kits/kit-index.ts";
import { dockerSocketPaths } from "./library/forbidden.ts";
import { LibraryIndex } from "./library/library-index.ts";
import { LibrarySweep } from "./library/library-sweep.ts";
import { dbSourcesStore, SourcesService } from "./library/sources-service.ts";
import { resolveAgentBindHosts } from "./mcp/bind-hosts.ts";
import { startAgentListener } from "./mcp/listener.ts";
import { createBrownieMcp } from "./mcp/server.ts";
import { AgentTokens } from "./mcp/tokens.ts";
import { listPeersTool } from "./mcp/tools/list-peers.ts";
import { listProjectsTool } from "./mcp/tools/list-projects.ts";
import { archiveTools, type OrgToolDeps, orgTools } from "./mcp/tools/org-tools.ts";
import { readSessionTool } from "./mcp/tools/read-session.ts";
import { replyTool } from "./mcp/tools/reply.ts";
import { requestAccessTool } from "./mcp/tools/request-access.ts";
import { requestFormTool } from "./mcp/tools/request-form.ts";
import { requestHandoffTool } from "./mcp/tools/request-handoff.ts";
import { type RestartForkPort, restartAgentTool } from "./mcp/tools/restart-agent.ts";
import { scheduleTools } from "./mcp/tools/schedule-tools.ts";
import { sendCommandTool } from "./mcp/tools/send-command.ts";
import { sendMessageTool } from "./mcp/tools/send-message.ts";
import { type SpawnableProfile, type SpawnPort, spawnAgentTool } from "./mcp/tools/spawn-agent.ts";
import { type StartSessionPort, startSessionTool } from "./mcp/tools/start-session.ts";
import { taskTools } from "./mcp/tools/task-tools.ts";
import { type TerminatePort, terminateAgentTool } from "./mcp/tools/terminate-agent.ts";
import { LoopGuard } from "./messaging/loop-guard.ts";
import { LoopResume } from "./messaging/loop-resume.ts";
import { Neighborhood } from "./messaging/neighborhood.ts";
import { Router } from "./messaging/router.ts";
import { agentActor } from "./principals/agent-actor.ts";
import { managerChain } from "./principals/manager-chain.ts";
import { type PublishPrincipal, publishPrincipal } from "./principals/principal-events.ts";
import { type AgentRecord, agentRecords, principalById } from "./principals/principal-store.ts";
import { SYSTEM, viewerOfAgent } from "./principals/viewer.ts";
import { ProfileIndex } from "./profiles/profile-index.ts";
import { ProjectDelete } from "./projects/project-delete.ts";
import { ProjectNotes } from "./projects/project-notes.ts";
import { ProjectService } from "./projects/project-service.ts";
import { ProjectWrites } from "./projects/project-writes.ts";
import { Presence } from "./push/presence.ts";
import { PushService } from "./push/push-service.ts";
import { type PushSender, vapidSubject, webPushSender } from "./push/sender.ts";
import { vapidKeys } from "./push/vapid.ts";
import { redactLinkSig } from "./redact.ts";
import { agentsRoutes } from "./routes/agents.ts";
import { agySignInRoutes } from "./routes/agy-sign-in.ts";
import { authRoutes } from "./routes/auth.ts";
import { chiefOfStaffRoutes } from "./routes/chief-of-staff.ts";
import { claudeSignInRoutes } from "./routes/claude-sign-in.ts";
import { codexSignInRoutes } from "./routes/codex-sign-in.ts";
import { credentialsRoutes } from "./routes/credentials.ts";
import { filesRoutes } from "./routes/files.ts";
import { formRequestsRoutes } from "./routes/form-requests.ts";
import { harnessRoutes } from "./routes/harnesses.ts";
import { hostRoutes } from "./routes/host.ts";
import { inboxRoutes } from "./routes/inbox.ts";
import { kitsRoutes } from "./routes/kits.ts";
import { libraryRoutes } from "./routes/library.ts";
import { linksRoutes } from "./routes/links.ts";
import { loopHoldsRoutes } from "./routes/loop-holds.ts";
import { manifestRoutes } from "./routes/manifest.ts";
import { meRoutes } from "./routes/me.ts";
import { messagesRoutes } from "./routes/messages.ts";
import { onboardingRoutes } from "./routes/onboarding.ts";
import { principalsRoutes } from "./routes/principals.ts";
import { profilesRoutes } from "./routes/profiles.ts";
import { projectFilesRoutes } from "./routes/project-files.ts";
import { projectsRoutes } from "./routes/projects.ts";
import { pushRoutes } from "./routes/push.ts";
import { runnerRoutes } from "./routes/runners.ts";
import { schedulesRoutes } from "./routes/schedules.ts";
import { secretsRoutes } from "./routes/secrets.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { shellRoutes } from "./routes/shell.ts";
import { statusRoutes } from "./routes/status.ts";
import { tasksRoutes } from "./routes/tasks.ts";
import { teamIconRoutes } from "./routes/team-icon.ts";
import { uploadsRoutes } from "./routes/uploads.ts";
import { usageRoutes } from "./routes/usage.ts";
import { signUpStateRoutes, usersRoutes } from "./routes/users.ts";
import { harnessInstalls } from "./runners/checks.ts";
import { ThisMachineConnection } from "./runners/connection/this-machine.ts";
import { ContainerManager } from "./runners/isolation/docker/agent-container.ts";
import { dbWorkloadSubnets } from "./runners/isolation/docker/networks.ts";
import type { VolumeUsage } from "./runners/isolation/docker/volumes.ts";
import { DockerIsolation } from "./runners/isolation/docker.ts";
import { HostIsolation } from "./runners/isolation/host.ts";
import { hostBwnDir, writeHostBwn } from "./runners/isolation/host-bin.ts";
import { ownerDriveGeneration } from "./runners/isolation/host-shared.ts";
import { SshHostIsolation } from "./runners/isolation/ssh-host.ts";
import { createMoveOnStart } from "./runners/move.ts";
import type { RunnerRegistry } from "./runners/registry.ts";
import { bootRunners, RunnerChecks, SshRunners } from "./runners/runners-service.ts";
import { sshDockerIsolation } from "./runners/ssh-docker.ts";
import { type DockerClient, dockerodeClient } from "./runtime/docker/client.ts";
import { refreshSysbox, sysboxPort, sysboxSupport } from "./runtime/docker/sysbox.ts";
import { findExecutable } from "./runtime/find-executable.ts";
import { WorkspaceHosts } from "./runtime/workspace-host.ts";
import { runtimeDir, runtimeRootPath } from "./runtime-dir.ts";
import { ScheduleService } from "./scheduling/schedule-service.ts";
import { ScheduleStore } from "./scheduling/schedule-store.ts";
import { Scheduler } from "./scheduling/scheduler.ts";
import { createSecretsFetch } from "./secrets/agent-fetch.ts";
import { createGitCredentialFetch } from "./secrets/git-credentials.ts";
import { SecretService, secretValue } from "./secrets/secret-service.ts";
import { SessionService } from "./sessions/session-service.ts";
import { moveToEndedSession } from "./sessions/start-over.ts";
import { sid6, TeamSettings } from "./settings/team-settings.ts";
import { maySpawn } from "./spawning/may-spawn.ts";
import { Reaper } from "./spawning/reaper.ts";
import { SpawnService } from "./spawning/spawn-service.ts";
import { TerminateService } from "./spawning/terminate-service.ts";
import { frameAncestors, registerStatic } from "./static.ts";
import { reconcile, reconcileOnReady } from "./supervisor/reconcile.ts";
import { TaskService } from "./tasks/task-service.ts";
import { TaskStore } from "./tasks/task-store.ts";
import { UploadService } from "./uploads/service.ts";
import { UploadSweep } from "./uploads/sweep.ts";
import { UsageService } from "./usage/usage-service.ts";
import { InviteService } from "./users/invites.ts";
import { UserAdminService } from "./users/user-admin.ts";
import { BROWNIE_VERSION } from "./version.ts";
import { HandoffService } from "./viewports/handoffs.ts";
import { viewportRoutes } from "./viewports/route.ts";
import { KeyedMutex } from "./workspace/lock.ts";
import { MAX_FRAME_BYTES, wsRoutes } from "./ws/route.ts";

declare module "fastify" {
  interface FastifyInstance {
    auth: Auth;
    db: Db;
    config: Config;
    runtimes: AgentRuntimes;
    /** Every agent's built-in browser (browser spec §4.1). */
    browsers: BrowserManager;
    bus: EventBus;
    /** Spec §6.2: the one recording path for org writes (frames, and a Chief of Staff's action rows). */
    orgActions: OrgActions;
    presence: Presence;
    push: PushService;
    /** Delivers Web Push messages (the push routes' Send a test uses it directly). */
    pushSender: PushSender;
    store: EventStore;
    inbox: InboxStore;
    chat: ChatStore;
    vault: Vault;
    workspace: Workspace;
    /** The Docker agents' volumes, measured for the Docker data usage route. */
    dockerVolumes: {
      usage: (ref: string) => Promise<VolumeUsage>;
    };
    /** The agents' containers: `index.ts` refreshes the `:main` images through it at boot. */
    containers: ContainerManager;
    /** Named workspaceLock because `lock` is a Fastify (websocket plugin) route method. */
    workspaceLock: KeyedMutex;
    profiles: ProfileIndex;
    /** The kits: their documents and rows, `kits/<name>/` for their trees; `default` is ensured at boot and on every scan. */
    kits: KitIndex;
    /** An agent's effective config: its config files resolved for a start (spec §6.1). */
    resolver: ConfigResolver;
    /** The one change path for agent config changes: notice, image refresh, restart when idle. */
    configChanges: ConfigChanges;
    agents: AgentService;
    /** The one writer of the drive's lists, which also keeps the shared folders at their place (projects spec §2.3). */
    acl: AclSync;
    /** The one place that changes a project (projects spec §5). */
    projects: ProjectService;
    /** The changes running in projects' folders, which a delete waits for. */
    projectWrites: ProjectWrites;
    /** Deletes archived projects for good, and knows which deletes run. */
    projectDelete: ProjectDelete;
    chiefOfStaff: ChiefOfStaffService;
    configs: ConfigService;
    /** Whether this host's Docker lists Sysbox (spec §4), read through a 60 s cache. */
    sysbox: () => Promise<SysboxSupport>;
    /** The agents' config folders on disk (`agents/<ref>/config/`). */
    configStore: AgentConfigStore;
    credentials: CredentialService;
    /** Runners spec §10.3: a lost ChatGPT sign-in's Inbox item. */
    signInLost: SignInLost;
    /** I3 §5.4: the in-memory "Sign in with Claude" attempts, one per user. */
    signIn: SignInAttempts;
    /** I3 §5.5: whether a working python3 (with `pty`) is on the host; probed once, then cached. */
    signInAvailable(): Promise<boolean>;
    /** Spec §14: the in-memory "Sign in with ChatGPT" device attempts, one per user. */
    codexSignIn: CodexDeviceLogin;
    /** Spec §8: the in-memory "Sign in with Google" attempts for Antigravity, one per user. */
    agySignIn: AgyLogin;
    secrets: SecretService;
    /** Chief of Staff spec §9: form requests. */
    forms: FormService;
    router: Router;
    neighborhood: Neighborhood;
    agentTokens: AgentTokens;
    spawner: SpawnService;
    /** B2 §7: starting a session (the start_session tool and the Session route). */
    sessions: SessionService;
    terminator: TerminateService;
    tasks: TaskService;
    usage: UsageService;
    invites: InviteService;
    userAdmin: UserAdminService;
    /** Publishes `principal_updated` for a principal; call after the change committed. */
    publishPrincipal: PublishPrincipal;
    teamSettings: TeamSettings;
    /** The live runners (runners spec §5.2): this machine's two, built at boot from the `runners` rows. */
    runners: RunnerRegistry;
    /** Each runner's last check result (runners spec §13.3); a failed row makes the runner's status (§6.4). */
    runnerChecks: RunnerChecks;
    /** Adding SSH runners, and trusting or re-pinning their host keys (runners spec §13.1). */
    sshRunners: SshRunners;
    reaper: Reaper;
    schedules: ScheduleService;
    scheduler: Scheduler;
    /** Viewport spec §6, browser spec §11: handoff requests (in-place update, 24 h expiry). */
    handoffs: HandoffService;
    agentListener: { port: number; close(): Promise<void> };
    uploads: UploadService;
    /** I5 §5.3: the Library's skills, discovered live. */
    library: LibraryIndex;
    /** I5 §9.2: skill sources (preview, add, check, update, remove, Undo). */
    skillSources: SourcesService;
  }
}

/** The harness whose sign-in flow (the `setup-token` bridge) Brownie runs; the flow itself is the adapter's. */
const SIGN_IN_HARNESS: HarnessId = "claude";

export interface AppDeps {
  db: Db;
  sql: postgres.Sql;
  webRoot?: string;
  logger?: boolean | object;
  /** Test fakes per harness, merged over the real adapters (a replaced `driver` also turns the journal off). */
  harnesses?: HarnessOverrides;
  /** What the boot probe reads the image's labels with; the Docker client unless a test says otherwise. */
  imageProbe?: ImageLabels;
  /** The Docker client; the real (lazily connecting) dockerode client unless a test injects a fake. */
  docker?: DockerClient;
  /** The clock of the scheduling timer and service; real time unless a test injects one. */
  clock?: () => Date;
  /** The scheduler's timer functions; the real ones unless a test injects them. */
  schedulerTimers?: {
    setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer: (t: ReturnType<typeof setTimeout>) => void;
  };
  /** Spawns the sign-in PTY bridge and the python3 probe (I3); the real `spawn` unless a test injects one. */
  signInSpawn?: typeof spawn;
  /** Tests only: stands in for reading the auth file Codex wrote (the fake Codex writes none). */
  codexReadAuth?: typeof readAuthFile;
  /** The server's own calls to Anthropic and OpenAI (an API key's check, its model list); the real `fetch` unless a test fakes it. */
  fetch?: typeof fetch;
  /**
   * Tests: the server's own harness calls (a token's check, `setup-token`, a ChatGPT model list, a refresh) use the host
   * binary even when This machine (Docker) is ready, so no test starts a throwaway container on the real daemon.
   */
  harnessCallsOnHost?: boolean;
  /** better-auth's scrypt when absent; tests inject a cheap one. */
  passwordHasher?: PasswordHasher;
  /** Delivers Web Push messages; the real `web-push` sender unless a test injects a fake. */
  pushSender?: PushSender;
  /** The drive (mindmount) with the server's admin token; the HTTP client at `BROWNIE_DRIVE_URL` unless a test
   *  injects a fake. */
  drive?: DriveClient;
  /** The Host user's home, where a Host runner mounts the drive; `os.homedir()` unless a test injects its own. */
  hostHome?: string;
  /** A Host mount point's state when a test's fake mindmount can't show it (`HostIsolation`'s `mountState`). */
  hostMountState?: (mountPoint: string) => Promise<"mounted" | "unmounted" | undefined>;
  /** The `fusermount3` that unmounts what a test's fake mindmount left (`HostIsolation`'s `fusermountBin`). */
  hostFusermountBin?: string;
  /** The server's ChatGPT refresh sweep (runners spec §10.3): on unless a test turns it off. */
  chatgptRefresh?: boolean;
  /**
   * Every start's server-address check (runners spec §9.3): on unless a test turns it off (its Host runner has no `bwn`
   * to run, and its agents reach no listener).
   */
  serverAddressCheck?: boolean;
}

export function loggerOptions(config: Config) {
  return {
    level: config.logLevel,
    serializers: {
      // Fastify's own request fields, with a signed link's `sig` taken out of the URL (spec §4.6, T7). A log call may
      // pass any object as `req`, not only a request.
      req: (req: FastifyRequest) => ({
        method: req.method,
        url: typeof req.url === "string" ? redactLinkSig(req.url) : undefined,
        version: req.headers?.["accept-version"],
        host: req.host,
        remoteAddress: req.ip,
        remotePort: req.socket?.remotePort,
      }),
    },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'res.headers["set-cookie"]',
        "*.password",
        "password",
        "*.CLAUDE_CODE_OAUTH_TOKEN",
        "*.env.CLAUDE_CODE_OAUTH_TOKEN",
        "*.*.CLAUDE_CODE_OAUTH_TOKEN",
        "*.ANTHROPIC_API_KEY",
        "*.env.ANTHROPIC_API_KEY",
        "*.*.ANTHROPIC_API_KEY",
        "*.OPENAI_API_KEY",
        "*.env.OPENAI_API_KEY",
        "*.*.OPENAI_API_KEY",
        "*.value",
        "*.*.value",
        // A form answer (Chief of Staff spec §9.4): one level per wildcard, so the paths above don't reach it.
        "req.body.answers.*.value",
        "req.body.answers.*.secret.value",
        "*.token",
        "*.env",
      ],
      censor: "[redacted]",
    },
    ...(config.isProduction ? {} : { transport: { target: "pino-pretty" } }),
  };
}

export async function buildApp(config: Config, deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger ?? loggerOptions(config),
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("config", config);
  app.decorate("db", deps.db);
  app.decorate("auth", createAuth(config, deps.db, deps.passwordHasher));
  registerErrorHandlers(app);
  // Spec §4.2: CORS for the shell contract routes only, ahead of the auth scope so a preflight never meets it.
  corsHook(app);
  // C2: every route registered from here on needs a signed-in human, except the public allow-list.
  authScope(app);

  // Spec §7.2: the drive must accept this server's tokens before anything else boots.
  const driveTokens = new DriveTokens(driveIssuer(config.secretKey));
  const drive =
    deps.drive ?? httpDriveClient({ url: config.driveUrl, token: (o) => driveTokens.admin(o) });
  await checkDriveIssuer(drive, config.driveUrl);
  // A test's own drive has no server to ask.
  if (!deps.drive) await checkDriveVersion(config.driveUrl);
  // Spec §7.3: the full reconcile, once: every carrier's ACL from the org chart as it is now.
  // The skills' carriers read the config store, the kits and the Library, which exist further down.
  let carriers: (() => Promise<SkillCarrier[]>) | undefined;
  let accounts: (() => Promise<AccountCarrier[]>) | undefined;
  let googleAccounts: (() => Promise<AccountCarrier[]>) | undefined;
  // Set once the ChatGPT refresh exists, further down; never in a test that leaves it off.
  let checkAccountLinks: (() => void) | undefined;
  // Its queue waits for every call, so a drive that hangs must fail one. Everyone else's calls may take long (a file).
  const aclDrive =
    deps.drive ??
    httpDriveClient({
      url: config.driveUrl,
      token: (o) => driveTokens.admin(o),
      timeoutMs: ACL_TIMEOUT_MS,
    });
  const bus = new EventBus();
  const projectsChanged = (ids: string[]) => bus.publishAll({ type: "projects_changed", ids });
  const acl = new AclSync({
    db: deps.db,
    drive: aclDrive,
    log: app.log,
    skillCarriers: async () => (carriers ? carriers() : []),
    // Unknown until the read model exists: no account's list is written before then.
    accountCarriers: async () => (accounts ? accounts() : null),
    // A project's id, or `everyone`: every read says whether it is blocked.
    blockedChanged: (id) => projectsChanged([id]),
    googleCarriers: async () => (googleAccounts ? googleAccounts() : null),
    onAccountsSynced: () => checkAccountLinks?.(),
  });
  app.decorate("acl", acl);
  await acl.syncAll().catch((err) => {
    acl.stop();
    throw err;
  });

  const lock = new KeyedMutex();
  const configStore = new AgentConfigStore({
    db: deps.db,
    docs: new ConfigDocuments(deps.db),
    drive,
    lock,
  });
  // Who uses a credential, secret, project or skill: read from the agents' config files.
  const readModel = new ConfigReadModel({ db: deps.db, configs: configStore });
  accounts = accountCarriers({ db: deps.db, readModel });
  // T-23 spec §16 M6: who is on each Google account, for its lost-sign-in count.
  googleAccounts = accountCarriers({ db: deps.db, readModel, kind: "google" });
  // S10 §8.2: the settings row loads before anything that reads it (the runtimes, boot reconciliation).
  const settings = await TeamSettings.load(deps.db, app.log, () => orgActions);
  app.decorate("teamSettings", settings);

  // A Host agent finds `bwn` on its PATH through this server's own launcher (Docker's image has its own), written now
  // and again before every Host start.
  const serverSid6 = sid6(await settings.serverId());
  const ensureHostBwn = config.allowHostRunners
    ? () => writeHostBwn(config.cliBundle, serverSid6)
    : undefined;
  await ensureHostBwn?.();

  const store = new EventStore(deps.db, app.log);
  const orgActions = new OrgActions({
    db: deps.db,
    bus,
    log: app.log,
    ...(deps.clock ? { now: deps.clock } : {}),
  });
  app.decorate("orgActions", orgActions);
  // C1: every Inbox write tells its people once it has committed.
  const inbox = new InboxStore({ db: deps.db, store, bus, log: app.log });
  // Runners spec §10.3, T-23 spec §16 M6: a lost sign-in's one Inbox item per account, per kind.
  const signInLost = new SignInLost({
    db: deps.db,
    drive,
    inbox,
    carriers: async (kind) => {
      const of = kind === "google" ? googleAccounts : accounts;
      return of ? of() : [];
    },
    // The clock is set further down; read when the item is written.
    now: () => clock(),
    // Built further down; read when an agent reports a refresh failure.
    refresh: () => chatgptRefresh,
    log: app.log,
  });
  app.decorate("signInLost", signInLost);
  const vault = new Vault(config.secretKey);
  // I5 §5.3: the Library validates profiles and resolves every start's skills. It reads the profile side through a
  // lazy port, because `ProfileIndex` is built with the Library.
  const library = new LibraryIndex({
    db: deps.db,
    readModel,
    hostClaudeDir: config.hostClaudeDir,
    drive,
    profiles: () => profiles,
    kits: () => kits,
    checkingSince: (id) => skillSources.checkingSince(id),
  });
  // dockerode connects lazily: constructing these makes no Docker call.
  const docker = deps.docker ?? dockerodeClient();
  // T-11 ruling §3: the Sysbox reading is warmed once, so an agent's Docker inside state is known before its first start.
  void refreshSysbox({ docker }).then(
    (reading) => app.log.info({ sysbox: reading }, "Docker inside: Sysbox read at start"),
    (err: unknown) => app.log.warn({ err }, "Docker inside: reading Sysbox at start failed"),
  );
  // Built before the runners: an SSH Host runner's isolation reads its binary names as it is built. What the adapters
  // call (`dockerReady`, `codexOnThisMachine`, the credentials) is declared further down and read only when used.
  const harnesses = buildHarnessRegistry({
    bins: config.harnessBins,
    image: { docker: deps.imageProbe ?? docker, ref: config.defaultImage },
    log: app.log,
    ...(deps.harnesses ? { overrides: deps.harnesses } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    claudeVerifyWhere: () =>
      dockerReady()
        ? {
            kind: "docker",
            docker,
            image: config.defaultImage,
            serverId: () => settings.serverId(),
            bin: config.harnessBins.claude.docker,
          }
        : config.allowHostRunners
          ? { kind: "host" }
          : { kind: "none" },
    codexModels: {
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      credential: (name) => credentials.codexListCredential(name),
      chatgpt: (accountKey) =>
        chatgptModels({ refresh: chatgptRefresh, caller: codexOnThisMachine }, accountKey),
    },
    agyModels: { credential: (name) => credentials.agyListCredential(name) },
    // Spec §16 S3: Verify of a Google sign-in runs `agy login --status` on a copy of its token file, on this machine.
    agyStatus: agyStatusCheck({
      drive,
      run: () =>
        dockerReady()
          ? containerAgyStatusRun({
              docker,
              image: config.defaultImage,
              serverId: () => settings.serverId(),
              bin: config.harnessBins.antigravity.docker,
              log: app.log,
            })
          : hostAgyStatusRun({ bin: config.harnessBins.antigravity.host }),
      log: app.log,
    }),
  });
  // The runner registry below needs the Docker transport, which needs this manager.
  // Each runner's Docker has its own manager (an SSH runner's on its Docker over the connection), named the same way.
  const containerManager = (on: DockerClient) =>
    new ContainerManager({
      docker: on,
      log: app.log,
      serverId: () => settings.serverId(),
      imageLabels: () =>
        Object.fromEntries(harnesses.all().map((a) => [a.id, a.binary.imageLabel])) as Record<
          HarnessId,
          string
        >,
    });
  const containers = containerManager(docker);
  // B1 (ADR 0049): the live processes of each workspace, one handle for the starts, the runtimes and the exec transport.
  // In memory only: boot's reconcile stops every leftover container before any start, so the counts start empty.
  const hosts = new WorkspaceHosts();
  // Spec §8.1: an agent's volumes are measured through the Docker API of its runner of record (the runtimes are built
  // below); a runner with no volumes has none.
  const dockerVolumes = {
    usage: async (ref: string): Promise<VolumeUsage> =>
      (await runtimes.recordedRunner(ref))?.isolation.volumeUsage?.(ref) ?? null,
  };
  const tokens = new AgentTokens();
  const neighborhood = new Neighborhood(deps.db);
  // The Docker transport's per-harness and per-agent reads, for every Docker runner.
  const dockerTransportReads = {
    commOf: (id: HarnessId) => harnesses.get(id).binary.name,
    binOf: (id: HarnessId) => harnesses.get(id).binary.docker,
    homeScrubOf: (id: HarnessId) => harnesses.get(id).dockerHomeScrub ?? [],
    // Antigravity spec §3.1: the customizations a start's home scrub removed, told in a passive notice.
    homeScrubbed: (id: string, removed: { path: string; adds: AgyCustomizationKind }[]) =>
      void runtimes.byId(id)?.homeScrubbedNotice(removed),
    // Antigravity spec §3.1: a joined start refuses a customization in the in-use home, with the workspace's copy.
    customizationRefusal: agyCustomizationMessage,
    // A process's transport starts from its loaded runtime (built below), which names the agent. An unloaded one
    // (never expected) falls back to the agent itself, its own owner in B1; B2's sessions always have a runtime.
    ownerOf: (id: string) => {
      const a = runtimes.byId(id)?.agent;
      const o = a && runtimes.byId(workspaceOwner(a))?.agent;
      return o ? { id: o.id, ref: o.ref } : undefined;
    },
  };
  // Runners spec §6.2: this machine's Connection (its Docker Engine asked once here) and its two Isolations, the two
  // this-machine rows upserted, and the registry built from every row. The Docker one holds the one ContainerManager,
  // the workspace counts and the exec transport's reads; the Host one the process journal, whose reap is real whatever
  // the driver (it only ever signals a pid whose start time matches).
  // The port is read live: with BROWNIE_AGENT_PORT=0 it is known once the listener is bound.
  const thisMachine = new ThisMachineConnection({ docker, agentPort: () => config.agentPort });
  // A this-machine runner's id, by its row (upserted at boot, before any workload or browser is made).
  const thisMachineRunnerId = (name: string) => async (): Promise<string> => {
    const [row] = await deps.db
      .select({ id: schema.runners.id })
      .from(schema.runners)
      .where(eq(schema.runners.name, name));
    if (!row) throw new Error(`The runner ${name} has no row.`);
    return row.id;
  };
  const hostRunnerId = thisMachineRunnerId(THIS_MACHINE_HOST);
  const dockerRunnerId = thisMachineRunnerId(THIS_MACHINE_DOCKER);
  const hostIsolation = new HostIsolation({
    connection: thisMachine,
    store,
    bwnDir: hostBwnDir(serverSid6),
    ...(ensureHostBwn ? { ensureBwn: ensureHostBwn } : {}),
    hosts,
    log: app.log,
    ...(deps.hostHome ? { home: deps.hostHome } : {}),
    ...(deps.hostMountState ? { mountState: deps.hostMountState } : {}),
    ...(deps.hostFusermountBin ? { fusermountBin: deps.hostFusermountBin } : {}),
    drive: { url: config.driveUrl, tokens: driveTokens, mindmountBin: config.mindmountBin },
    serverId: () => settings.serverId(),
    // The install rows of its check: each harness's host binary, run as the server's own OS user.
    installs: {
      harnesses: harnessIdSchema.options.map((id) => ({ id, bin: config.harnessBins[id].host })),
      user: os.userInfo().username,
    },
    // Runners spec §11: this machine's Host keeps today's browser container, on this machine's Docker.
    browser: hostRunnerBrowser({
      connection: thisMachine,
      network: async () => hostBrowsersNetwork(await containers.identity()),
      identity: async () => ({
        serverId: await settings.serverId(),
        runnerId: await hostRunnerId(),
      }),
      serverUid: process.getuid?.() ?? -1,
    }),
    // Only the real driver's processes are ours to journal (spec §12): a fake process's pid isn't.
    trackProcesses: !Object.values(deps.harnesses ?? {}).some((o) => o?.driver),
  });
  const awaitingConnect = new Set<string>();
  const refOf = async (id: string) => (await principalById(deps.db, id))?.ref;
  const subnetsOf = (runnerId: () => Promise<string>) =>
    dbWorkloadSubnets({ db: deps.db, runnerId, pool: config.agentSubnets });
  // As for Host: an injected drive (a test's fake) has no server to mount, so the workload has no sidecar nor relay.
  const dockerDrive = deps.drive
    ? undefined
    : {
        tokens: driveTokens,
        generationOf: (id: string) => ownerDriveGeneration(store, id),
        mountImage: MOUNT_IMAGE,
      };
  const runners = await bootRunners({
    db: deps.db,
    connection: thisMachine,
    isolations: {
      host: hostIsolation,
      docker: new DockerIsolation({
        connection: thisMachine,
        containers,
        hosts,
        refOf,
        runnerId: dockerRunnerId,
        // This machine (Docker)'s row is upserted at boot, before any workload is ensured.
        subnets: subnetsOf(dockerRunnerId),
        transport: dockerTransportReads,
        log: app.log,
        checkImage: config.defaultImage,
        ...(dockerDrive
          ? {
              drive: dockerDrive,
              relay: {
                image: config.relayImage,
                drivePort: Number(new URL(config.driveUrl).port) || 80,
                agentPort: () => config.agentPort,
                ends: () => ({
                  driveSocket: config.driveSocket,
                  agentSocket: config.agentSocket,
                  serverUid: process.getuid?.() ?? 0,
                  serverGid: process.getgid?.() ?? 0,
                }),
              },
            }
          : {}),
      }),
    },
    allowHostRunners: () => config.allowHostRunners,
    vault,
    log: app.log,
    awaitingConnect,
    // An SSH runner (runners spec §13): its way back ends at the agent listener's and the drive's sockets here. An SSH
    // Docker runner's workloads are a Docker isolation on its own Docker, sharing the workspace counts and the
    // transport's reads; an SSH Host runner's run as the SSH user, sharing the workspace counts.
    ssh: {
      maxSessions: config.sshMaxSessions,
      serverSid6,
      tunnel: {
        agent: () => ({ kind: "unix", path: config.agentSocket }),
        drive: () => ({ kind: "unix", path: config.driveSocket }),
      },
      docker: (runner) =>
        sshDockerIsolation(runner, {
          containers: containerManager,
          hosts,
          refOf,
          subnets: (id) => subnetsOf(async () => id),
          transport: dockerTransportReads,
          log: app.log,
          checkImage: config.defaultImage,
          ...(dockerDrive ? { drive: { ...dockerDrive, relayImage: config.relayImage } } : {}),
        }),
      host: (runner) =>
        new SshHostIsolation({
          connection: runner.connection,
          runnerId: runner.id,
          machine: runner.name,
          store,
          tokens: driveTokens,
          // The host's own `mindmount` and harnesses, by name on the SSH user's PATH (each adapter's `binary.name`, so
          // `agy` for Antigravity); the install rows check them there.
          mindmountBin: "mindmount",
          installs: {
            harnesses: harnessInstalls(harnesses),
            user: runner.user,
          },
          // This server's own bwn, written to the host before each start (D88).
          cliBundle: config.cliBundle,
          serverSid6,
          hosts,
          log: app.log,
          serverId: () => settings.serverId(),
          trackProcesses: !Object.values(deps.harnesses ?? {}).some((o) => o?.driver),
        }),
    },
  });
  app.decorate("runners", runners);
  const runnerChecks = new RunnerChecks({
    onError: (err) => app.log.warn({ err }, "a runner check failed"),
  });
  runners.useChecks(runnerChecks);
  app.decorate("runnerChecks", runnerChecks);
  app.decorate(
    "sshRunners",
    new SshRunners({
      db: deps.db,
      vault,
      runners,
      allowHostRunners: () => config.allowHostRunners,
      awaitingConnect,
    }),
  );
  const policy = new PolicyInputs({ runners });
  // Spec §5.1: `default` exists from the first boot; a missing one is re-created, an invalid one left as is.
  const kits = new KitIndex({
    db: deps.db,
    drive,
    library,
    readModel,
    policy,
    skillsChanged: () => acl.syncSkills(),
    changes: () => configChanges,
    actions: orgActions,
  });
  await kits.ensureDefault();
  // Runners spec §12.3: a harness call of the server's own (a check, a sign-in, a model list) runs on this machine, in a
  // throwaway container when This machine (Docker) is ready, else with the host binary.
  const dockerReady = () =>
    !deps.harnessCallsOnHost && runners.status(THIS_MACHINE_DOCKER).state === "ready";
  const codexOnThisMachine = () =>
    dockerReady()
      ? containerCodexCaller({
          docker,
          image: config.defaultImage,
          serverId: () => settings.serverId(),
          bin: config.harnessBins.codex.docker,
          log: app.log,
        })
      : hostCodexCaller({ bin: config.harnessBins.codex.host });
  // Once, at boot: a harness whose binary doesn't run is reported not installed, and the server still starts.
  await harnesses.probe();
  const profiles: ProfileIndex = new ProfileIndex({
    db: deps.db,
    drive,
    config,
    library,
    policy,
    runners,
    configs: configStore,
    kits,
    log: app.log,
    harnesses,
    secretValue: (key) => secretValue(deps.db, vault, key),
    actions: orgActions,
  });
  const resolver = new ConfigResolver({
    configs: configStore,
    library,
    kits,
    serverImage: config.defaultImage,
    warmWindowMinutes: () => settings.get().warmWindowMinutes,
    // A session runs its parent's config. The system's read of an id the session row holds.
    parentOf: async (session) =>
      (await agentRecords(deps.db, SYSTEM, eq(schema.agents.id, session.reportsTo)))[0],
  });
  const workspace = new Workspace({ drive, library, lock });
  // Runners spec §7.6: a start's files are written to the drive with a token for the agent's folder, read-only for the agent.
  const drivePrepare = new DrivePrepare({
    drive,
    aclDrive,
    library,
    harnesses,
    generatedAcl: (ownerId) => acl.generatedAcl(ownerId),
    rewriteAcl: (agentId) => void acl.attempt([{ kind: "agent", agentId }]),
    onUnansweredAcl: (agentId) => void acl.rewriteUnanswered(agentId),
    hasSharedFolder: (path) => acl.hasSharedFolder(path),
    listReachedShared: (agentId, id) => acl.listReachedShared(agentId, id),
    log: app.log,
    onSignInLost: (kind, accountKey, etag) => signInLost.raise(kind, accountKey, { etag }),
  });
  // Runners spec §11: whether the browser can run is its runner's to say (its Isolation's), asked of the agent's runner
  // by name. A runner this server doesn't know has nothing to warn about here: the browser's own start reads it as
  // unsupported. A runner whose isolation has no browser (SSH Host) is `no_browser`; `runner` is its label (CPO cl.55).
  const browserSupportOn = async (
    name: string | undefined,
  ): Promise<
    { ok: true } | { ok: false; reason: UnsupportedReason; runner: string | undefined }
  > => {
    const isolation = name === undefined ? undefined : runners.get(name)?.isolation;
    const runner = name === undefined ? undefined : runnerLabel(name);
    if (isolation && !isolation.capabilities.browser)
      return { ok: false, reason: "no_browser", runner };
    const s = isolation?.browserSupport
      ? await isolation.browserSupport()
      : ({ ok: true } as const);
    return s.ok ? s : { ok: false, reason: s.reason, runner };
  };
  const prepareStart = createPrepareStart({
    db: deps.db,
    config,
    harnesses,
    vault,
    prepare: drivePrepare,
    resolver,
    lock,
    runners,
    hosts,
    neighborhood,
    browserSupported: browserSupportOn,
    // T-11 §6.7: the agent's Docker inside setting as its agent.yaml has it, and Sysbox read fresh at each start.
    dockerSetting: async (ref) => (await configStore.dockerOf(ref)).enabled,
    sysbox: (o) => sysboxSupport({ docker }, o),
  });
  // Browser spec §9: an agent's Browser setting as written in its agent.yaml (false for an agent Brownie doesn't know).
  const browserOn = async (id: string) => {
    const a = await store.agentByIdSystem(id);
    return a ? (await configStore.browserOf(a.ref)).enabled : false;
  };
  const taskStore = new TaskStore({ db: deps.db, clock: () => store.clock() });
  // Viewport spec §6: the runtimes read and resolve each agent's open request through it (built lazily, after them).
  const handoffs = new HandoffService({
    db: deps.db,
    store,
    inbox,
    browserOn,
    tasks: taskStore,
    runtimes: () => runtimes,
    log: app.log,
  });
  // Chief of Staff spec §9: form requests.
  const forms = new FormService({
    db: deps.db,
    tasks: taskStore,
    inbox,
    bus,
    log: app.log,
    clock: () => store.clock(),
    // Built further down; read when an answer arrives.
    answering: () => ({ secrets: app.secrets, configs, store, runtimes }),
    // Built further down; read when an agent asks for access (spec §4).
    access: () => ({
      settingOn: async (ref, c) =>
        c === "browser"
          ? (await configStore.browserOf(ref)).enabled
          : (await configStore.dockerOf(ref)).enabled,
      startedWith: (id, c) => {
        const started = runtimes.startedOf(id)?.config;
        if (!started) return undefined;
        return c === "browser"
          ? started.browser?.enabled === true
          : started.docker?.enabled === true;
      },
      browserSupport: async (ref) => browserSupportOn(await configStore.runnerOf(ref)),
      sysbox: () => sysboxSupport({ docker }),
      sandboxedOf: async (ref) => {
        const name = await configStore.runnerOf(ref);
        return name === undefined ? undefined : runners.get(name)?.isolation.capabilities.sandboxed;
      },
    }),
    // Built further down; read when an agent asks to delete a project or a person approves it.
    deletes: () => app.projectDelete,
  });
  app.decorate("forms", forms);
  // Browser spec §4.1: one manager for every agent's browser container. Its holds read the runtimes live (built below;
  // an unloaded runtime holds nothing: no process, no takeover, no open request it knows of).
  const browsers = new BrowserManager({
    config,
    uid: process.getuid?.() ?? -1,
    gid: process.getgid?.() ?? -1,
    holds: {
      agentAwake: (id) => runtimes.byId(id)?.hasProcess() ?? false,
      takenOver: (id) => runtimes.byId(id)?.takenOver() ?? false,
      requestOpen: (id) => runtimes.byId(id)?.requestOpen() ?? false,
    },
    agentOf: async (id) => {
      const a = await store.agentByIdSystem(id);
      if (!a) return undefined;
      // Runners spec §11: the profile is always a volume; the files the browser sees are the owner's home and
      // downloads volumes on a Docker runner, the owner's drive folder on this machine's Host.
      const owner = await ownerRef(deps.db, a);
      const names = await containers.names(a.ref);
      const runner = runners.get(
        (await resolver.runnerOf(a, runtimes.startedOf(workspaceOwner(a)))) ?? "",
      );
      if (!runner) throw new Error("the agent's runner isn't known");
      const ownerNames = await containers.names(owner);
      return {
        ref: a.ref,
        // Its runner's own Docker and Connection (runners spec §11); none on a runner without the browser.
        runner: runner.isolation.browser,
        runnerName: runner.name,
        storage: {
          serverId: await settings.serverId(),
          ownerId: workspaceOwner(a),
          ownerRef: owner,
          profile: names.browser,
          files:
            runner.isolation.kind === "docker"
              ? { kind: "volumes", home: ownerNames.home, downloads: ownerNames.downloads }
              : { kind: "folder", path: runner.isolation.paths(owner).cwd },
        },
        browser: await configStore.browserOf(a.ref),
      };
    },
    // Spec §10: the proxy password is the only secret the browser reads, at each start, written only to proxy.conf.
    secrets: { valueOf: (key) => secretValue(deps.db, vault, key) },
    // A start failed on the proxy: the agent's passive `browser_start_failed` notice (a loaded runtime: one that tried).
    onStartProblem: (id, problem) => {
      void runtimes
        .byId(id)
        ?.browserStartFailed(problem)
        .catch((err: unknown) =>
          app.log.error({ agent: id, err }, "queuing the browser notice failed"),
        );
    },
    log: app.log,
  });
  // Runners spec §7.7: a workspace's cwd on its runner keys Claude's transcript folders, which the session code reads
  // and writes on the drive.
  const cwdOf = async (owner: AgentRecord): Promise<string | undefined> => {
    const name = await resolver.runnerOf(owner, runtimes.startedOf(owner.id));
    return name ? runners.get(name)?.isolation.paths(owner.ref).cwd : undefined;
  };
  const runtimes = new AgentRuntimes({
    store,
    handoffs,
    browser: browsers,
    configs: configStore,
    acl,
    sysbox: sysboxPort({ docker }),
    bus,
    prepareStart,
    // Runners spec §6.6: a start whose agent names another runner than its runner of record moves its workspace first.
    moveOnStart: createMoveOnStart({
      db: deps.db,
      runners,
      lock,
      hosts,
      configs: configStore,
      drive,
      acl,
      tokens,
      browsers,
      // A spawned agent's running process stops through its own runtime: no crash is seen or shown.
      stopForMove: (id, move) => runtimes.stopForMove(id, move),
      // Each spawned agent the move stopped wakes once it is done (or failed), its cut turn's nudge delivered.
      wakeAfterMove: (id) => runtimes.wakeAfterMove(id),
      log: app.log,
    }),
    signInLost,
    ...(deps.serverAddressCheck === false ? {} : { serverId: () => settings.serverId() }),
    tokens,
    log: app.log,
    // S10 §8.2: read live; `settingsChanged()` below re-arms the runtimes' timers on a change.
    defaultWarmWindowMinutes: settings.warmWindowMinutes,
    // S6 §9.1: reports forward through the Router (built below; runtimes are created lazily, after it exists).
    forward: (f) => router.forward(f),
    // B2 §7.5 step 5: the SessionService (built below) checks a fork's first turn.
    forkGuard: (i) => sessions.checkFork(i),
    keptFork: (id) => sessions.keptFork(id),
    // Start over (spec §6.2): main's conversation moves to an ended session (built below with the workspace lock).
    moveToEndedSession: (main, by, opts) =>
      moveToEndedSession(
        {
          db: deps.db,
          store,
          workspace,
          harnesses,
          resolver,
          runtimes,
          drive,
          cwdOf,
          log: app.log,
        },
        main,
        by,
        opts,
      ),
    // A restored ex-main that can't resume is ended again (the AgentService is built below).
    onExMainResumeFailed: (id) => agents.rearchiveExMain(id),
    // Every start, stop and cleanup goes through the agent's runner (runners spec §5.3).
    runners,
    hosts,
    images: { resolver },
    harnesses,
  });
  // Browser spec §4.1: `live.browser` follows the manager's state on the agent's status frame.
  browsers.onChange((id) => runtimes.byId(id)?.publishStatus());
  settings.onChange((prev, next) => {
    if (prev.warmWindowMinutes !== next.warmWindowMinutes) void runtimes.settingsChanged();
  });
  const loopGuard = new LoopGuard({
    settings,
    store,
    inbox,
    runtimes,
    log: app.log,
    clock: () => store.clock(),
    newId: randomUUID,
  });
  const router = new Router({
    db: deps.db,
    store,
    inbox,
    runtimes,
    bus,
    log: app.log,
    neighborhood,
    loopGuard,
    attachedPaths: (agentId, rows) => app.uploads.attachedPaths(agentId, rows),
  });
  const projectNotes = new ProjectNotes({
    db: deps.db,
    acl,
    store,
    adopt: (agentId, rowId) => runtimes.adoptNotice(agentId, rowId),
    place: async (agentId) => {
      const agent = await store.agentByIdSystem(agentId);
      if (!agent) throw new Error(`There is no agent ${agentId}.`);
      return placeOf({ db: deps.db, resolver, runtimes, runners }, agent);
    },
    log: app.log,
  });
  app.decorate("projectWrites", new ProjectWrites({}));
  app.decorate(
    "projects",
    new ProjectService({
      db: deps.db,
      acl,
      drive,
      writes: app.projectWrites,
      notes: projectNotes,
      deleting: (id) => app.projectDelete.running(id),
      requests: forms,
      log: app.log,
      changed: projectsChanged,
      actions: orgActions,
    }),
  );
  app.decorate(
    "projectDelete",
    new ProjectDelete({
      db: deps.db,
      acl,
      writes: app.projectWrites,
      projects: app.projects,
      requests: forms,
      drive,
      looker: aclDrive,
      log: app.log,
      changed: projectsChanged,
    }),
  );
  // No delete runs yet: those that a request started before a crash have stopped.
  await forms.clearApproving();
  const configChanges = new ConfigChanges({
    agents: dbConfigChangeAgents(deps.db, resolver, configStore),
    store,
    runtimes,
    bus,
    log: app.log,
    kits,
    resolver,
    profiles,
    actions: orgActions,
    runners,
    secretNames: dbSecretNames(deps.db),
    hiddenCarriers: dbHiddenCarriers(deps.db),
    // Each on its own: one that fails is tried again and doesn't keep back the other.
    carriersChanged: () => acl.attempt([{ kind: "skills" }, { kind: "accounts" }]),
    // Docker inside spec §5.4: a capability turned on resolves the agent's open request for it.
    onCapabilityOn: (agentId, capability, actor) =>
      forms.resolveAlreadyOn(agentId, capability, actor),
  });
  // Read in the lists' queue, so through its drive client: each call has a limit, the read as a whole has none.
  const reads = answeredReads(aclDrive);
  const readLibrary = library.through(reads.drive);
  const whoHasSkills = skillCarriers({
    configs: new AgentConfigStore({
      db: deps.db,
      docs: new ConfigDocuments(deps.db),
      drive: reads.drive,
      lock,
    }),
    kits: new KitIndex({
      db: deps.db,
      drive: reads.drive,
      library: readLibrary,
      readModel,
      policy,
    }),
    library: readLibrary,
  });
  carriers = () => reads.read(whoHasSkills);
  await acl.syncSkills();
  // Only a drive that doesn't answer stops the boot. Any other failure (a refused list, a refused listing, the database)
  // is logged by `AclSync` and tried again, and Brownie starts.
  await acl.syncAccounts().catch((err) => {
    if (noAnswer(err)) throw err;
  });
  // S9: schedules (a `next_run_at` column and one in-process timer), started after boot reconciliation, stopped first.
  const clock = deps.clock ?? (() => new Date());
  const scheduleStore = new ScheduleStore();
  const scheduler: Scheduler = new Scheduler({
    db: deps.db,
    store,
    schedules: scheduleStore,
    loopGuard,
    runtimes,
    bus,
    log: app.log,
    now: clock,
    ...deps.schedulerTimers,
    // Browser spec §11: the handoff expiry rides the scheduler's tick (at least once a minute).
    expireHandoffs: (now) => handoffs.expireDue(now),
    // Chief of Staff spec §9.7: so does the form request expiry (decided by the database's clock).
    expireForms: () => forms.expireDue(),
  });
  const schedules = new ScheduleService({
    db: deps.db,
    store,
    schedules: scheduleStore,
    now: clock,
    teamZone: config.teamTimezone,
    onChanged: () => {
      scheduler.rearm();
      bus.publishAll({ type: "schedules_changed" });
    },
    statusOf: (a) => runtimes.statusOf(a as Parameters<typeof runtimes.statusOf>[0]),
    actions: orgActions,
  });
  app.decorate("schedules", schedules);
  app.decorate("scheduler", scheduler);
  app.decorate("handoffs", handoffs);
  const publishPrincipalFrame: PublishPrincipal = async (id) => {
    try {
      await publishPrincipal({ bus, db: deps.db, configs: configStore }, id);
    } catch (err) {
      app.log.warn({ err, principal: id }, "publishing a principal update failed");
    }
  };
  app.decorate("publishPrincipal", publishPrincipalFrame);
  const agents = new AgentService({
    publishPrincipal: publishPrincipalFrame,
    db: deps.db,
    acl,
    profiles,
    kits,
    workspace,
    lock,
    configs: configStore,
    runtimes,
    log: app.log,
    router,
    bus,
    actions: orgActions,
    created: configChanges,
    runners,
    teamDefaultRunner: () => settings.get().defaultRunner,
    harnesses,
    policy,
    scheduling: schedules,
    forms,
    inbox,
    // B3 §8.1: called only from an archive, after these services exist (they are built below).
    ending: {
      terminate: async (id) => {
        await terminator.terminate(id, null);
      },
      reassignTasks: (sessionAgentId, parentId) =>
        tasks.reassignFromEnded(sessionAgentId, parentId),
      recordEnded: (sessionAgentId, parentId, by) =>
        sessions.recordEnded(sessionAgentId, parentId, by),
      handOffMoved: async (moved) => {
        for (const { id, sender } of moved) {
          const row = await store.pendingJoined(id);
          if (!row) continue;
          // A person's moved message wakes the parent as theirs does (an errored one makes its attempt).
          void runtimes
            .deliver(
              row,
              sender,
              row.kind === "scheduled"
                ? "scheduled"
                : row.kind === "message"
                  ? undefined
                  : "task_message",
            )
            .catch((err: unknown) =>
              app.log.info({ err, message: id }, "a moved message stays pending"),
            );
        }
      },
      recordRestored: (sessionAgentId, parentId, by) =>
        sessions.recordRestored(sessionAgentId, parentId, by),
    },
  });
  const configs = new ConfigService({
    db: deps.db,
    store: configStore,
    resolver,
    lock,
    kits,
    runners,
    runtimes,
    configChanges,
    agents,
    projects: app.projects,
    log: app.log,
    harnesses,
    secretValue: (key) => secretValue(deps.db, vault, key),
    browserSupport: browserSupportOn,
    sysbox: () => sysboxSupport({ docker }),
    defaultImage: config.defaultImage,
  });
  app.decorate("configs", configs);
  app.decorate("sysbox", () => sysboxSupport({ docker }));
  app.decorate("configStore", configStore);
  const credentials = new CredentialService({
    db: deps.db,
    vault,
    accounts: new ChatgptAccounts({ drive, aclDrive, log: app.log }),
    onChatgptSignedInAgain: () => checkAccountLinks?.(),
    agyAccounts: new AgyAccounts({ drive, log: app.log }),
    onGoogleSignedIn: () => acl.syncAccounts(),
    harnesses,
    readModel,
    runtimes,
    inbox,
    now: clock,
    log: app.log,
    actions: orgActions,
    signInLost,
  });
  app.decorate("credentials", credentials);
  // I3 §5.4: before UserAdminService, which ends a disabled user's attempt.
  const signInSpawn = deps.signInSpawn ?? spawn;
  // Sign-in temp folders (0700, removed after use) live in the server's private runtime folder.
  const signInDirs = await runtimeDir("sign-in");
  app.decorate(
    "signIn",
    new SignInAttempts({
      // Runners spec §12.3: `docker run -it` of the base image when This machine (Docker) is ready, else the host PTY.
      // A machine with no Docker CLI falls back to the host PTY.
      startPty: () =>
        startSetupTokenPty({
          dockerReady,
          docker: async () => ({
            image: config.defaultImage,
            bin: harnesses.get(SIGN_IN_HARNESS).binary.docker,
            serverId: await settings.serverId(),
            docker,
            spawnFn: signInSpawn,
            parent: signInDirs,
          }),
          host: () => ({
            bin: harnesses.get(SIGN_IN_HARNESS).binary.host,
            spawnFn: signInSpawn,
            parent: signInDirs,
          }),
        }),
      run: (pty) => runSetupToken(pty),
      verify: (value) => harnesses.get(SIGN_IN_HARNESS).verifyCredential("oauth_token", value),
      credentials,
      now: () => clock().getTime(),
      log: app.log,
    }),
  );
  let pythonProbe: Promise<boolean> | undefined;
  app.decorate("signInAvailable", () => {
    pythonProbe ??= probePython(signInSpawn);
    return pythonProbe;
  });
  app.decorate(
    "codexSignIn",
    new CodexDeviceLogin({
      bin: config.harnessBins.codex.host,
      container: () =>
        dockerReady()
          ? {
              docker,
              image: config.defaultImage,
              serverId: () => settings.serverId(),
              bin: config.harnessBins.codex.docker,
              log: app.log,
            }
          : undefined,
      loginDir: await realpath(await runtimeDir("codex-login")),
      readAuthFile: deps.codexReadAuth ?? readAuthFile,
      store: async (r) => {
        const saved = await credentials.fromChatgptSignIn(r);
        return { outcome: saved.outcome, name: saved.credential.name };
      },
      log: app.log,
    }),
  );
  void app.codexSignIn.sweep().catch(() => {});
  // Spec §8: `agy login --no-browser` where Codex's sign-in runs (a throwaway of the base image when This machine
  // (Docker) is ready, else the host PTY in a fresh HOME); the token is stored by `fromGoogleSignIn`.
  const agyLoginDirs = await runtimeDir("agy-login");
  app.decorate(
    "agySignIn",
    new AgyLogin({
      startPty: () =>
        startAgyLoginPty({
          dockerReady,
          docker: async () => ({
            image: config.defaultImage,
            bin: config.harnessBins.antigravity.docker,
            serverId: await settings.serverId(),
            docker,
            spawnFn: signInSpawn,
            parent: agyLoginDirs,
          }),
          host: async () => {
            // `AGY_LOGIN_SCRIPT` names agy by its absolute path (#362).
            const bin = await findExecutable(config.harnessBins.antigravity.host);
            if (!bin) throw new Error("agy isn't installed");
            return { bin, spawnFn: signInSpawn, parent: agyLoginDirs };
          },
        }),
      store: (r) => credentials.fromGoogleSignIn(r),
      now: () => clock().getTime(),
      log: app.log,
    }),
  );
  app.decorate(
    "usage",
    new UsageService({ db: deps.db, now: clock, timezone: () => config.teamTimezone }),
  );
  app.decorate(
    "invites",
    new InviteService({ db: deps.db, now: clock, publicUrl: config.publicUrl, bus }),
  );
  app.decorate(
    "userAdmin",
    new UserAdminService({
      db: deps.db,
      now: clock,
      bus,
      signIn: app.signIn,
      publishPrincipal: publishPrincipalFrame,
      ownerDisabledChanged: (id, disabled) => runtimes.ownerDisabledChanged(id, disabled),
    }),
  );
  app.decorate(
    "secrets",
    new SecretService({
      db: deps.db,
      vault,
      readModel,
      profiles,
      kits,
      runtimes,
      log: app.log,
      actions: orgActions,
    }),
  );
  app.decorate("vault", vault);
  app.decorate("profiles", profiles);
  app.decorate("kits", kits);
  app.decorate("resolver", resolver);
  app.decorate("configChanges", configChanges);
  app.decorate("agents", agents);
  app.decorate(
    "chiefOfStaff",
    new ChiefOfStaffService({
      agents,
      db: deps.db,
      lock,
      harnesses,
      runners,
      teamDefaultRunner: () => settings.get().defaultRunner,
    }),
  );
  app.decorate("workspaceLock", lock);
  app.decorate("workspace", workspace);
  app.decorate("dockerVolumes", dockerVolumes);
  app.decorate("containers", containers);
  app.decorate("store", store);
  app.decorate("inbox", inbox);
  app.decorate("chat", new ChatStore(deps.db, app.log));
  app.decorate("bus", bus);
  const presence = new Presence(() => Date.now());
  app.decorate("presence", presence);
  // Web Push: the VAPID keys derive from the root secret; neither is ever logged.
  const pushSender =
    deps.pushSender ?? webPushSender(vapidKeys(config.secretKey), vapidSubject(config.publicUrl));
  app.decorate("pushSender", pushSender);
  const push = new PushService({
    db: deps.db,
    inbox,
    agents,
    bus,
    presence,
    sender: pushSender,
    now: clock,
    log: app.log,
    teamName: settings.customName,
  });
  app.decorate("push", push);
  push.start();
  app.decorate("runtimes", runtimes);
  app.decorate("browsers", browsers);
  app.decorate("neighborhood", neighborhood);
  app.decorate("router", router);
  app.decorate("agentTokens", tokens);
  const spawner = new SpawnService({
    db: deps.db,
    store,
    profiles,
    workspace,
    configs: configStore,
    router,
    runtimes,
    runners,
    log: app.log,
    closing: () => runtimes.supervisor.closing(),
    publishPrincipal: publishPrincipalFrame,
    acl,
  });
  app.decorate("spawner", spawner);
  const sessions = new SessionService({
    db: deps.db,
    store,
    workspace,
    harnesses,
    resolver,
    runtimes,
    router,
    actions: orgActions,
    drive,
    cwdOf,
    log: app.log,
    publishPrincipal: publishPrincipalFrame,
    closing: () => runtimes.supervisor.closing(),
  });
  app.decorate("sessions", sessions);
  const terminator = new TerminateService({
    db: deps.db,
    store,
    runtimes,
    router,
    log: app.log,
    publishPrincipal: publishPrincipalFrame,
    forms,
    inbox,
    acl,
  });
  app.decorate("terminator", terminator);
  const tasks = new TaskService({
    db: deps.db,
    store,
    inbox,
    tasks: taskStore,
    router,
    runtimes,
    bus,
    log: app.log,
    loopGuard,
    actions: orgActions,
  });
  app.decorate("tasks", tasks);
  // S7 §10.3: the spawned-agent sweep, started after boot reconciliation, stopped first on close.
  const reaper = new Reaper({
    store,
    runtimes,
    terminator,
    agents,
    workspace,
    runners,
    log: app.log,
    now: () => Date.now(),
  });
  app.decorate("reaper", reaper);
  // U3 §13.5: uploads into agent workspaces, and the 24h sweep of unsent ones (started after boot, stopped first).
  const uploads = new UploadService({
    db: deps.db,
    drive,
    lock,
    log: app.log,
    // As `cwdOf`: the running process's runner, else agent.yaml's.
    runnerOf: async (id) => {
      const a = await store.agentByIdSystem(id);
      return a ? resolver.runnerOf(a, runtimes.startedOf(workspaceOwner(a))) : undefined;
    },
    runners,
    now: clock,
  });
  app.decorate("uploads", uploads);
  const uploadSweep = new UploadSweep({ uploads, log: app.log, now: clock });
  // Runners spec §10.3: the server refreshes every ChatGPT sign-in before Codex would, every 10 minutes and at boot.
  const chatgptRefresh = new ChatgptRefresh({
    db: deps.db,
    drive,
    carriers: async () => (accounts ? accounts() : []),
    runner: () => refreshRunnerOf(codexOnThisMachine()),
    lock,
    now: clock,
    log: app.log,
    onLost: (accountKey) => signInLost.raise("chatgpt", accountKey),
  });
  if (deps.chatgptRefresh !== false) checkAccountLinks = () => chatgptRefresh.checkLinks();
  const expiryCheck = new ExpiryCheck({
    db: deps.db,
    inbox,
    zone: config.teamTimezone,
    now: clock,
    log: app.log,
  });
  // I5 §5.3, §9.2, §9.4: the Library's skills and their sources, and the sweep that purges them.
  const sourcesStore = dbSourcesStore(deps.db);
  const libraryChanged = (e?: { addFailed?: string }) => {
    library.forgetWalks();
    bus.publishAll({
      type: "library_changed",
      ...(e?.addFailed ? { addFailed: e.addFailed } : {}),
    });
  };
  // One staging folder per running app, so another server of this user (or a test app) never sweeps this one's previews.
  // Previews live in memory only, so nothing in it outlives the app.
  const libraryStaging = path.join(runtimeRootPath(), `library-${randomUUID()}`);
  const skillSources: SourcesService = new SourcesService({
    store: sourcesStore,
    usedByAny: (names, viewer) => library.usedByAny(names, viewer),
    usersForRefusal: (names, viewer) => library.usersForRefusal(names, viewer),
    drive,
    tmpRoot: libraryStaging,
    hostClaudeDir: config.hostClaudeDir,
    forbidden: {
      home: os.homedir(),
      dockerSockets: dockerSocketPaths(process.env, os.homedir()),
    },
    githubUrl: config.githubUrl,
    publish: libraryChanged,
    purgeAfter: (ms) => librarySweep.purgeAfter(ms),
    // After the Library lock is released (spec §9.6); `by` is the bare user handle.
    captureLibrary: (skills) => configChanges.captureLibrary(skills),
    onLibraryChanged: (e) => configChanges.libraryChanged(e),
    log: (message, err) => app.log.error({ err }, message),
    actions: orgActions,
  });
  const librarySweep = new LibrarySweep({
    sources: skillSources,
    store: sourcesStore,
    drive,
    publish: libraryChanged,
    log: (message, err) => app.log.error({ err }, message),
  });
  app.decorate("library", library);
  app.decorate("skillSources", skillSources);
  let agentListener: { port: number; close(): Promise<void> } | undefined;
  let unwatchRunners: (() => void) | undefined;
  // Stop agents before the DB closes (index.ts closes the DB after app.close()).
  app.addHook("onClose", async () => {
    // A send still waiting for a boot that failed must not hold the agent listener open.
    router.close();
    // Its calls to the drive end at once. A row it is removing is waited for below, before the DB closes.
    const deletesStopped = app.projectDelete.stop();
    acl.stop();
    unwatchRunners?.();
    await push.stop();
    expiryCheck.stop();
    chatgptRefresh.stop();
    await rm(libraryStaging, { recursive: true, force: true });
    reaper.stop();
    uploadSweep.stop();
    scheduler.stop();
    await librarySweep.stop();
    // The closing latch first (spec §5.6): nothing may start once shutdown has begun. Then hibernate("shutdown").
    await runtimes.close();
    // The Host drive mounts are the server's children: none outlives it.
    await hostIsolation.close();
    // Every SSH runner's connection (and its reconnect timer) ends with the server.
    await runners.close();
    // Browser spec §4.6: then every awake browser closes gracefully, except one with an open handoff request.
    await closeBrowsersForShutdown(
      browsers,
      (id) => runtimes.byId(id)?.requestOpen() ?? false,
      app.log,
    );
    // Sign-in attempts hold a host process (I3 §5.4): ended before the DB closes.
    await app.signIn.closeAll();
    await app.codexSignIn.close();
    await app.agySignIn.close();
    // Every process has exited: no token may outlive it (spec §5.2). Then the agent listener (§5.3).
    tokens.revokeAll();
    await agentListener?.close();
    // A sweep that was under way finishes against a closing server (nothing starts); the DB closes after this hook.
    await reaper.idle();
    await uploadSweep.idle();
    await expiryCheck.idle();
    await chatgptRefresh.idle();
    await scheduler.idle();
    await skillSources.idle();
    await projectNotes.idle();
    await deletesStopped;
  });

  await app.register(statusRoutes, { sql: deps.sql });
  await app.register(authRoutes, {
    db: deps.db,
    frameAncestors: frameAncestors(clientOrigins(config)),
  });
  await app.register(meRoutes);
  await app.register(linksRoutes);
  await app.register(chiefOfStaffRoutes);
  await app.register(onboardingRoutes);
  await app.register(principalsRoutes);
  await app.register(hostRoutes);
  await app.register(runnerRoutes);
  await app.register(harnessRoutes, { harnesses });
  await app.register(libraryRoutes);
  // One `@fastify/websocket` for both WebSocket routes (a second registration would handle each upgrade twice). ws
  // defaults to 100 MiB frames, each JSON.parsed whole; client messages are tiny.
  await app.register(async (sockets) => {
    await sockets.register(websocket, { options: { maxPayload: MAX_FRAME_BYTES } });
    await sockets.register(wsRoutes);
    await sockets.register(viewportRoutes, { browsers });
  });
  await app.register(agentsRoutes, { harnesses });
  await app.register(credentialsRoutes);
  await app.register(claudeSignInRoutes);
  await app.register(codexSignInRoutes, { harnesses });
  await app.register(agySignInRoutes, { harnesses });
  await app.register(usageRoutes);
  await app.register(signUpStateRoutes, { db: deps.db });
  await app.register(usersRoutes);
  await app.register(settingsRoutes, { db: deps.db });
  await app.register(secretsRoutes);
  await app.register(formRequestsRoutes);
  await app.register(profilesRoutes);
  await app.register(kitsRoutes);
  await app.register(inboxRoutes);
  await app.register(shellRoutes);
  await app.register(teamIconRoutes);
  await app.register(manifestRoutes);
  await app.register(pushRoutes);
  await app.register(loopHoldsRoutes, {
    resume: new LoopResume({ store, guard: loopGuard, router, inbox }),
  });
  await app.register(tasksRoutes);
  await app.register(schedulesRoutes);
  await app.register(messagesRoutes);
  await app.register(uploadsRoutes);
  await app.register(filesRoutes);
  await app.register(projectsRoutes);
  // `aclDrive`'s calls have a time limit, so a listing of a project's files ends when the drive hangs.
  await app.register(projectFilesRoutes, { looker: aclDrive });
  await registerStatic(app, deps.webRoot, frameAncestors(clientOrigins(config)));
  // The agent listener (spec §5.3) starts before boot reconciliation: step 6 can start agents, and Claude connects to
  // its MCP servers only at startup. A bind failure fails the boot.
  try {
    agentListener = await listenForAgents(config, {
      db: deps.db,
      vault,
      serverId: () => settings.serverId(),
      docker,
      tokens,
      store,
      handoffs,
      forms,
      router,
      neighborhood,
      runtimes,
      resolver,
      harnesses,
      spawner,
      sessions,
      terminator,
      profiles,
      tasks,
      schedules,
      org: {
        agents,
        config: configs,
        profiles,
        kits,
        library,
        sources: skillSources,
        credentials,
        secrets: app.secrets,
        settings,
        runners,
        bus,
        projects: app.projects,
        forms,
        actions: orgActions,
      },
      browsers,
      browserOn,
      log: app.log,
    });
  } catch (err) {
    await app
      .close()
      .catch((e: unknown) => app.log.error({ err: e }, "closing after a failed boot failed"));
    throw err;
  }
  app.decorate("agentListener", agentListener);
  // Boot reconciliation (spec §5.7): after the migrations, before the server listens. Leftovers of the previous run
  // are reaped and stopped through each runner's isolation.
  // Runners spec §11: the browsers on each runner's own Docker, at boot and when a runner turns ready again.
  const browserAgents = {
    stateOf: async (id: string) => {
      const a = await store.agentByIdSystem(id);
      if (!a) return "unknown" as const;
      return a.terminatedAt ? "terminated" : a.archivedAt ? "archived" : "live";
    },
    browserOn,
    requestOpen: async (id: string) => (await handoffs.open(id)) !== undefined,
    // The runner its workspace is recorded on: a browser left on another one is a former runner's (spec §11).
    runnerOf: async (id: string) => {
      const a = await store.agentByIdSystem(id);
      if (!a) return null;
      const [row] = await deps.db
        .select({ runnerId: schema.agents.workloadRunnerId })
        .from(schema.agents)
        .where(eq(schema.agents.id, workspaceOwner(a)));
      return row?.runnerId ?? null;
    },
  };
  try {
    await reconcile({
      store,
      runners,
      db: deps.db,
      serverId: () => settings.serverId(),
      supervisor: runtimes.supervisor,
      runtimes,
      handoffs,
      browsers: async () => {
        await reconcileBrowsers({
          runners: runners.all(),
          manager: browsers,
          agents: browserAgents,
          log: app.log,
        });
      },
      forward: (f) => router.forward(f),
      log: app.log,
    });
    // A runner that turns ready again is reconciled as at boot (runners spec §10.3).
    unwatchRunners = reconcileOnReady({
      runners,
      db: deps.db,
      serverId: () => settings.serverId(),
      store,
      // The owner's own process, or any process of its workspace (a hibernated owner's session runs in its workload).
      live: (id) => {
        if (hosts.live(id).size > 0) return true;
        const status = runtimes.byId(id)?.statusFrame().status;
        return status !== undefined && status !== "hibernated" && status !== "errored";
      },
      recover: async (id, runnerId) => (await runtimes.load(id))?.recover(runnerId),
      // Its browsers too: a runner skipped while unreachable is never taken for empty (spec §11).
      browsers: async (runner) => {
        await reconcileBrowsers({
          runners: [runner],
          manager: browsers,
          agents: browserAgents,
          log: app.log,
          when: "ready",
        });
      },
      log: app.log,
    });
    router.bootDone();
    void reaper.run();
    reaper.start();
    void uploadSweep.run();
    uploadSweep.start();
    void expiryCheck.run();
    expiryCheck.start();
    if (deps.chatgptRefresh !== false) {
      // Runners spec §12.3: a throwaway a crash left may hold an account file; it goes before the first refresh runs.
      void settings
        .serverId()
        .then((id) => sweepThrowaways(docker, id, app.log))
        .catch((err: unknown) => app.log.warn({ err }, "sweeping leftover throwaways failed"))
        .then(() => chatgptRefresh.run());
      chatgptRefresh.start();
    }
    scheduler.start();
    // I5 §9.4: no Undo survives a restart; interrupted GitHub adds finish in the background. A failed purge is logged, not fatal.
    await librarySweep
      .bootPurge()
      .catch((e: unknown) => app.log.error({ err: e }, "library boot purge failed"));
    librarySweep.start();
    // I3 §5.2: a crashed server's sign-in temp dirs.
    void sweepStaleDirs(signInDirs, clock().getTime());
  } catch (err) {
    // A wake may already have started a process. The onClose hook closes the agent listener after the runtimes. A
    // failing close is logged and never masks the boot's error.
    await app
      .close()
      .catch((e: unknown) => app.log.error({ err: e }, "closing after a failed boot failed"));
    throw err;
  }
  return app;
}

/** Where an agent sees the drive, on the runner its workspace runs on (a session's is its parent's). */
async function placeOf(
  d: {
    db: Db;
    resolver: ConfigResolver;
    runtimes: Pick<AgentRuntimes, "startedOf">;
    runners: Pick<RunnerRegistry, "get">;
  },
  a: AgentRecord,
): Promise<{ driveRoot: string; host: boolean }> {
  const name = await d.resolver.runnerOf(a, d.runtimes.startedOf(workspaceOwner(a)));
  const runner = name === undefined ? undefined : d.runners.get(name);
  if (!runner) throw new Error("the agent's runner isn't known");
  return {
    driveRoot: runner.isolation.paths(await ownerRef(d.db, a)).driveRoot,
    host: !runner.isolation.capabilities.sandboxed,
  };
}

/**
 * Binds the agent listener (spec §5.1, §5.3) with the Brownie MCP behind it. With `BROWNIE_AGENT_PORT=0` the port
 * the OS chose becomes `config.agentPort` before any agent can start. It also answers on `BROWNIE_AGENT_SOCKET`.
 */
async function listenForAgents(
  config: Config,
  d: {
    db: Db;
    /** Opens the granted secrets `POST /api/secrets` returns. */
    vault: Vault;
    serverId: () => Promise<string>;
    docker: ReturnType<typeof dockerodeClient>;
    tokens: AgentTokens;
    store: EventStore;
    handoffs: HandoffService;
    forms: FormService;
    router: Router;
    neighborhood: Neighborhood;
    runtimes: AgentRuntimes;
    resolver: ConfigResolver;
    harnesses: HarnessRegistry;
    spawner: SpawnPort;
    sessions: StartSessionPort & RestartForkPort;
    terminator: TerminatePort;
    profiles: Pick<ProfileIndex, "spawnable">;
    tasks: TaskService;
    schedules: ScheduleService;
    /** The services the org tools call; the caller's own row is `store.agentByIdSystem`. */
    org: Omit<
      OrgToolDeps,
      "viewer" | "loadAgent" | "agentActor" | "facing" | "agentByRef" | "driveRootOf"
    >;
    /** The `/browser` relay's manager and the agent's Browser setting (browser spec §6.4). */
    browsers: BrowserManager;
    browserOn(agentId: string): Promise<boolean>;
    log: FastifyInstance["log"];
  },
) {
  const bind = resolveAgentBindHosts({
    ...(config.agentHosts ? { override: config.agentHosts } : {}),
    interfaces: os.networkInterfaces(),
    localAllowed: config.allowHostRunners,
    warn: (msg) => d.log.warn(msg),
  });
  const mcp = createBrownieMcp({
    version: BROWNIE_VERSION,
    onerror: (err) => d.log.error({ err }, "Brownie MCP request failed"),
    loadCaller: (id) => d.store.agentByIdSystem(id),
    tools: async (caller) => {
      // Vis §4.2: the caller as the viewer of every lookup its tools make, read fresh once per request.
      const viewer = await viewerOfAgent(d.db, caller.id);
      // I2 §6.2: the spawn tools describe the running process, so they follow the config it started with.
      const started = d.runtimes.startedOf(caller.id)?.config;
      const spawns = !!started && maySpawn(caller, started);
      // The enum is what the process started with, less the profiles that are missing or invalid now; the
      // descriptions and skills are the profiles' current ones. With none left, only terminate_agent stays.
      const spawnable = spawns ? await d.profiles.spawnable(started.maySpawn) : [];
      const maySession =
        ((caller.kind === "persistent" && !caller.chiefOfStaff) || caller.kind === "session") &&
        !caller.archivedAt &&
        !caller.terminatedAt &&
        !!started &&
        d.harnesses.get(started.harness).harnessCapabilities.sessions;
      const agentByRef = (ref: string) => d.store.agentByRef(ref, viewer);
      // The drive's mount on the runner this agent's workspace runs on: a session's is its parent's.
      const driveRootOf = async (a: AgentRecord) =>
        (await placeOf({ ...d, runners: d.org.runners }, a)).driveRoot;
      return [
        sendMessageTool(d.router, started?.harness),
        replyTool(d.router, started?.harness),
        sendCommandTool({
          caller,
          viewer,
          runtimes: d.runtimes,
          store: d.store,
          resolver: d.resolver,
          harnesses: d.harnesses,
          spawned: caller.kind === "ephemeral",
        }),
        ...taskTools({
          tasks: d.tasks,
          loadAgent: (id) => d.store.agentByIdSystem(id),
          agentActor: (id) => agentActor(d.db, id),
          facing: (want) => d.store.facing(want, viewer),
          actions: d.org.actions,
        }),
        // Q12 and I7 §9.1: persistent agents and sessions (Q68); a spawned agent never sees the schedule or restart tools.
        ...(caller.kind === "persistent" || caller.kind === "session"
          ? [
              restartAgentTool({
                caller,
                viewer,
                agentActor: (id) => agentActor(d.db, id),
                store: d.store,
                runtimes: d.runtimes,
                resolver: d.resolver,
                router: d.router,
                db: d.db,
                actions: d.org.actions,
                sessions: d.sessions,
              }),
              ...scheduleTools({
                schedules: d.schedules,
                teamZone: config.teamTimezone,
                loadAgent: (id) => d.store.agentByIdSystem(id),
                facing: (want) => d.store.facing(want, viewer),
                actions: d.org.actions,
              }),
            ]
          : []),
        requestHandoffTool({ caller, handoffs: d.handoffs }),
        requestFormTool({ caller, viewer, forms: d.forms }),
        requestAccessTool({ caller, forms: d.forms }),
        listPeersTool({
          neighborhood: d.neighborhood,
          viewer,
          statusOf: (a) => d.runtimes.statusOf(a),
          backgroundOf: (a) => d.runtimes.backgroundOf(a),
        }),
        listProjectsTool({
          projects: d.org.projects,
          loadAgent: (id) => d.store.agentByIdSystem(id),
          agentActor: (id) => agentActor(d.db, id),
          agentByRef,
          driveRootOf,
        }),
        readSessionTool({
          caller,
          resolve: async (want) => {
            const found = await d.store.agentByArg(want, viewer);
            return found.kind === "agent" ? found.row : null;
          },
          managerChain: (id) => managerChain(d.db, id),
          store: d.store,
          statusOf: (a) => d.runtimes.statusOf(a),
        }),
        ...(caller.chiefOfStaff
          ? orgTools({
              ...d.org,
              viewer,
              loadAgent: (id) => d.store.agentByIdSystem(id),
              agentActor: (id) => agentActor(d.db, id),
              facing: (want) => d.store.facing(want, viewer),
              agentByRef,
              driveRootOf,
            })
          : []),
        ...(spawns
          ? [
              ...(spawnable.length
                ? [
                    spawnAgentTool({
                      spawn: d.spawner,
                      profiles: spawnable as [SpawnableProfile, ...SpawnableProfile[]],
                      harness: started?.harness,
                    }),
                  ]
                : []),
              terminateAgentTool({ terminate: d.terminator }),
            ]
          : []),
        // B2 §7.1: a live persistent agent that isn't a Chief of Staff, or a session (a sibling), on a harness that
        // sessions. Its running process decides the harness, like the spawn tools. B3 §8.1: the same agents end and
        // restore sessions with archive_agent and unarchive_agent (the Chief of Staff has them in orgTools).
        ...(maySession
          ? [
              startSessionTool({
                caller,
                sessions: d.sessions,
                store: d.store,
                harness: started.harness,
              }),
              ...archiveTools({
                viewer,
                agents: d.org.agents,
                loadAgent: (id) => d.store.agentByIdSystem(id),
                agentActor: (id) => agentActor(d.db, id),
                actions: d.org.actions,
              }),
            ]
          : []),
      ];
    },
  });
  // An unknown agent is treated like an ended (archived or terminated) one: its token can't act.
  const isEnded = async (agentId: string) => {
    const a = await d.store.agentByIdSystem(agentId);
    return !a || a.archivedAt !== null || a.terminatedAt !== null;
  };
  const listener = await startAgentListener({
    hosts: bind.hosts,
    port: config.agentPort,
    allowedSources: bind.allowedSources,
    // The Docker relay's way in (runners spec §9.2).
    socketPath: config.agentSocket,
    version: BROWNIE_VERSION,
    serverId: d.serverId,
    tokens: d.tokens,
    isEnded,
    mcp,
    secrets: createSecretsFetch({ db: d.db, vault: d.vault, resolver: d.resolver, log: d.log }),
    gitCredential: createGitCredentialFetch({
      db: d.db,
      vault: d.vault,
      resolver: d.resolver,
      log: d.log,
    }),
    harnessHook: (id, p) => d.runtimes.byId(id)?.hook(p),
    log: d.log,
    relay: new BrowserRelay({
      tokens: d.tokens,
      isEnded,
      browserOn: d.browserOn,
      manager: d.browsers,
      log: d.log,
    }),
  });
  if (config.agentPort === 0) config.agentPort = listener.port;
  d.log.info(
    { hosts: listener.hosts, port: listener.port, socket: listener.socketPath },
    "agent listener ready",
  );
  return listener;
}
