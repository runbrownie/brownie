import type {
  AgentConfigFile,
  AgentConfigResponse,
  ProfileIssue,
  SysboxSupport,
} from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { stringify } from "yaml";
import type { ConfigField } from "@/features/config/fields";
import type { IdentityDraft } from "@/features/config/identity";
import { ConfigFormScope, type RawTarget } from "@/features/config/scope";
import type { ConfigDraft } from "@/features/config/use-config-draft";
import { readYamlRecord, writeYamlRecord } from "@/features/config/yaml-record";
import { runnersQueryOptions } from "@/features/runners/api";
import { runnersBody } from "@/test/session-fixtures";

type Files = Record<AgentConfigFile, string>;
type Rec = Record<string, unknown>;

/**
 * Test-only: a fresh query client per render (the pickers read host skills, secrets and profiles through it). It
 * starts with both this-machine runners listed, so a runner's capabilities are known without a request.
 */
export function QueryWrap({
  client: given,
  children,
}: {
  client?: QueryClient;
  children: ReactNode;
}) {
  const [client] = useState(() => {
    if (given) return given;
    const fresh = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fresh.setQueryData(runnersQueryOptions.queryKey, runnersBody());
    return fresh;
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** agent.yaml's text for a record: `{}` is an empty file. */
export const yamlText = (v: Rec) => (Object.keys(v).length === 0 ? "" : stringify(v));

/** Test-only: a router that only knows the pages a section links to, provided without rendering any route (the
 *  section renders at once, and its `Link`s resolve to hrefs). */
function stubRouter() {
  const root = createRootRoute();
  const stub = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null });
  return createRouter({
    routeTree: root.addChildren([
      stub("/skills/$group/$name/$"),
      stub("/kits/$name"),
      stub("/profiles/$name"),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

export type HarnessProps = {
  /** agent.yaml as a record (the common case), or `files` for any file's text. */
  yaml?: Rec;
  files?: Partial<Files>;
  issues?: ProfileIssue[];
  effective?: AgentConfigResponse["effective"];
  status?: AgentConfigResponse["status"];
  stale?: boolean;
  /** The bundled skills' names (`config/skills/`). */
  bundledSkills?: string[];
  /** The host's Sysbox support (the config payload's `host`). */
  sysbox?: SysboxSupport;
  /** No `host` yet (the payload hasn't loaded). */
  noHost?: boolean;
  /** The saved effective view (the kits in layer order, entries with sources). */
  capabilities?: AgentConfigResponse["capabilities"];
  /** The query client (a test that seeds the cache); a fresh one otherwise. */
  client?: QueryClient;
  /** Hears agent.yaml as a record after every change (null while it doesn't parse as a mapping). */
  onYaml?: (v: Rec | null) => void;
  onFiles?: (files: Files) => void;
};

/** A draft over local state, shaped as a config draft (the files; no identity). */
function useLocalDraft({
  yaml = {},
  files: start,
  issues = [],
  effective = null,
  status = null,
  stale = false,
  bundledSkills = [],
  capabilities = null,
  sysbox = "present",
  noHost = false,
  onYaml,
  onFiles,
}: HarnessProps): ConfigDraft {
  const [initial] = useState<Files>(() => ({
    "agent.yaml": yamlText(yaml),
    "persona.md": "",
    "settings.json": "",
    "mcp.json": "",
    "codex.toml": "",
    "antigravity.json": "",
    ...start,
  }));
  const [files, setFiles] = useState(initial);
  const setFile: ConfigDraft["actions"]["setFile"] = (f, next) =>
    setFiles((p) => {
      const out = { ...p, [f]: next(p[f]) };
      onFiles?.(out);
      if (f === "agent.yaml") onYaml?.(readYamlRecord(out[f]));
      return out;
    });
  const dirty = new Set(
    (Object.keys(files) as AgentConfigFile[]).filter((f) => files[f] !== initial[f]),
  );
  return {
    state: {
      files,
      saved: initial,
      dirty,
      issues,
      effective,
      status,
      changes: [],
      bundledSkills,
      capabilities,
      ...(noHost ? {} : { host: { sysbox, defaultImage: "ghcr.io/usebrownie/brownie/base:main" } }),
    },
    actions: {
      setFile,
      setYaml: (u) => setFile("agent.yaml", (t) => writeYamlRecord(t, u)),
      discard: () => setFiles(initial),
      save: async () => null,
      reload: async () => {},
    },
    meta: { saving: false, stale },
  };
}

/** Test-only: a local draft handed to `children` (a form variant takes it whole). */
export function DraftHarness({
  children,
  client,
  ...props
}: HarnessProps & { children: (d: ConfigDraft) => ReactNode }) {
  const d = useLocalDraft(props);
  const [router] = useState(stubRouter);
  return (
    <QueryWrap client={client}>
      <RouterContextProvider router={router}>{children(d)}</RouterContextProvider>
    </QueryWrap>
  );
}

/** Test-only: the form's provider over a local draft, for a field or a section on its own. */
export function ScopeHarness({
  readOnly,
  disabledReason,
  onShowRaw,
  identity,
  scopeRef,
  profileFields,
  children,
  ...props
}: HarnessProps & {
  readOnly?: boolean;
  disabledReason?: string;
  onShowRaw?: (at: RawTarget) => void;
  /** The agent's identity slice (an agent's form); absent in a profile's or a kit's. */
  identity?: IdentityDraft;
  /** The profile or kit a form edits; absent for an agent. */
  scopeRef?: { kind: "profile" | "kit"; name: string };
  /** The fields a profile's form owns profile.yaml issues for. */
  profileFields?: ReadonlySet<ConfigField>;
  children: ReactNode;
}) {
  return (
    <DraftHarness {...props}>
      {(d) => (
        <ConfigFormScope
          {...d}
          readOnly={readOnly}
          disabledReason={disabledReason}
          onShowRaw={onShowRaw}
          identity={identity}
          scopeRef={scopeRef}
          profileFields={profileFields}
        >
          {children}
        </ConfigFormScope>
      )}
    </DraftHarness>
  );
}
