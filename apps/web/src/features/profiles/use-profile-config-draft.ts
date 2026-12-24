import {
  type AgentConfigFile,
  ApiError,
  type CapabilityView,
  type ConfigDoc,
  type ConfigHashes,
  emptyDoc,
  HARNESSES,
  harnessIdSchema,
  type ProfileConfigResponse,
  type ProfileIssue,
  type PutProfileConfigBody,
  profileIssueSchema,
} from "@brownie/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { stringify as stringifyToml } from "smol-toml";
import { stringify } from "yaml";
import { z } from "zod";
import { profileConfigQueryOptions, putProfileConfig } from "@/features/config/api";
import { isRec } from "@/features/config/tolerant";
import { readTomlRecord } from "@/features/config/toml-record";
import type { ConfigDraft, SaveOptions } from "@/features/config/use-config-draft";
import { readYamlRecord, writeYamlRecord } from "@/features/config/yaml-record";

type Rec = Record<string, unknown>;
type PutProfileConfigResponse = Awaited<ReturnType<typeof putProfileConfig>>;
type Files = Record<AgentConfigFile, string>;
/** One edited file: its text, and the text it was loaded as when the edit started (an edit back to it is dropped). */
type FileEdit = { content: string; base: string };
type Edits = Partial<Record<AgentConfigFile, FileEdit>>;
/** The edits and the profile's file hashes when the first of them started: what a save is checked against. */
type Draft = { edits: Edits; baseHashes: ConfigHashes };

export type ProfileConfigDraft = ConfigDraft<PutProfileConfigResponse>;

const FILES: readonly AgentConfigFile[] = [
  "agent.yaml",
  "persona.md",
  "settings.json",
  "mcp.json",
  "codex.toml",
  "antigravity.json",
];
const NO_HASHES: ConfigHashes = {
  "profile.yaml": null,
  "settings.json": null,
  "codex.toml": null,
  "antigravity.json": null,
  "mcp.json": null,
};
const NO_ISSUES: readonly ProfileIssue[] = [];
const NO_NAMES: readonly string[] = [];
const issuesBody = z.object({ issues: z.array(profileIssueSchema) });

const jsonText = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/**
 * A profile's config doc as the form's files. The form's yaml part is `agent.yaml`; for a profile it holds
 * profile.yaml's mapping (env, skills, model and the rest live there; spec §7.3). There is no persona here.
 */
export function docFiles(doc: ConfigDoc): Files {
  // The doc's `settings` goes in the buffer ownFileOf names: codex.toml for Codex (TOML), else settings.json (JSON),
  // Antigravity included: its antigravity.json is JSON and the server writes the part there. antigravity.json's own
  // buffer stays empty, as the other harness's file does.
  const own = ownFileOf(doc);
  return {
    "agent.yaml": Object.keys(doc.yaml).length === 0 ? "" : stringify(doc.yaml, { lineWidth: 0 }),
    "persona.md": "",
    "settings.json": own === "settings.json" ? jsonText(doc.settings) : "",
    "mcp.json": jsonText(doc.mcp),
    "codex.toml": own === "codex.toml" ? tomlText(doc.settings) : "",
    "antigravity.json": "",
  };
}

/** The harness-owned file a profile's `settings` part lives in (spec §9.1): its harness's registered permissions file. */
function ownFileOf(doc: Pick<ConfigDoc, "yaml">): "settings.json" | "codex.toml" {
  const h = harnessIdSchema.safeParse(doc.yaml.harness);
  // "settings.json" is the draft's buffer key for the settings part, not a file written: the server saves the part to
  // the harness's own file (antigravity.json for Antigravity).
  return h.success && HARNESSES[h.data].permissionsFile === "codex.toml"
    ? "codex.toml"
    : "settings.json";
}

const tomlText = (v: Rec) => (Object.keys(v).length === 0 ? "" : stringifyToml(v));

const readJsonRecord = (text: string): Rec | null => {
  if (text.trim() === "") return {};
  try {
    const v: unknown = JSON.parse(text);
    return isRec(v) ? v : null;
  } catch {
    return null;
  }
};

/** The files back as the doc a save sends; null when one doesn't parse (the form only writes parsable text). */
function filesDoc(files: Files): ConfigDoc | null {
  const yaml = readYamlRecord(files["agent.yaml"]);
  // Never the other harness's file: a Codex profile sends codex.toml's table, never settings.json.
  const settings = yaml
    ? ownFileOf({ yaml }) === "codex.toml"
      ? readTomlRecord(files["codex.toml"])
      : readJsonRecord(files["settings.json"])
    : null;
  const mcp = readJsonRecord(files["mcp.json"]);
  if (!yaml || !settings || !mcp || !isRec(mcp.mcpServers)) return null;
  return { yaml, settings, mcp: { ...mcp, mcpServers: mcp.mcpServers } };
}

/**
 * The profile editor's draft of the Configuration tab (spec §12.5), shaped as the agent's (`ConfigDraft`) so the
 * profile form uses the same sections: the profile's config doc is read into the form's files, edits are kept per
 * file, and a save sends the doc back with the hashes the edits started from. A 409 is `meta.stale`; Reload drops the
 * edits (nothing is merged, as on Configure). The editor owns it (one draft per file across the tabs), so `data` may
 * still be loading; `bundledSkills` are the profile's own `skills/` folders.
 */
export function useProfileConfigDraft(
  name: string,
  data: ProfileConfigResponse | undefined,
  /** The profile detail's effective view (its kits' layers); the Kits section's reorder line reads it. */
  capabilities: CapabilityView | null = null,
): ProfileConfigDraft {
  const qc = useQueryClient();
  const { mutateAsync, isPending } = useMutation({
    mutationKey: ["profile-config", name, "save"],
    mutationFn: (body: PutProfileConfigBody) => putProfileConfig(name, body),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [stale, setStale] = useState(false);
  const [refused, setRefused] = useState<readonly ProfileIssue[] | null>(null);
  const doc = data?.doc;
  const hashes = data?.hashes ?? NO_HASHES;
  const loaded = useMemo(() => docFiles(doc ?? emptyDoc()), [doc]);

  const files = useMemo(
    () => Object.fromEntries(FILES.map((f) => [f, draft?.edits[f]?.content ?? loaded[f]])) as Files,
    [draft, loaded],
  );
  const dirty = useMemo(() => new Set(FILES.filter((f) => draft?.edits[f] !== undefined)), [draft]);

  const setFile = useCallback(
    (file: AgentConfigFile, next: (prev: string) => string) =>
      setDraft((prev) => {
        const e = prev?.edits[file];
        const base = e?.base ?? loaded[file];
        const content = next(e?.content ?? base);
        const { [file]: _was, ...rest } = prev?.edits ?? {};
        const edits: Edits = content === base ? rest : { ...rest, [file]: { content, base } };
        return Object.keys(edits).length === 0
          ? null
          : { edits, baseHashes: prev?.baseHashes ?? hashes };
      }),
    [loaded, hashes],
  );
  const setYaml = useCallback(
    (update: (prev: Rec) => Rec) => setFile("agent.yaml", (text) => writeYamlRecord(text, update)),
    [setFile],
  );

  const settle = useCallback(() => {
    setDraft(null);
    setStale(false);
    setRefused(null);
  }, []);

  const save = useCallback(
    async (opts?: SaveOptions) => {
      if (!draft) return null;
      const sent = filesDoc(files);
      if (!sent) return null;
      let r: PutProfileConfigResponse;
      try {
        r = await mutateAsync({
          doc: sent,
          baseHashes: draft.baseHashes,
          ...(opts?.acknowledgedRisk ? { acknowledgedRisk: opts.acknowledgedRisk } : {}),
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === "changed_on_disk") {
          setStale(true);
          return null;
        }
        const body = e instanceof ApiError ? issuesBody.safeParse(e.body) : null;
        if (body?.success) {
          setRefused(body.data.issues);
          return null;
        }
        throw e;
      }
      // Same tick: the saved doc lands in the cache as the edits that were sent leave the draft. An edit made while
      // the save was in flight stays, based on the saved files and their new hashes.
      const { queryKey } = profileConfigQueryOptions(name);
      qc.setQueryData(queryKey, (old) =>
        old ? { ...old, doc: sent, hashes: r.hashes, issues: r.issues } : old,
      );
      const now = docFiles(sent);
      setDraft((prev) => {
        if (!prev) return null;
        const edits: Edits = {};
        for (const f of FILES) {
          const e = prev.edits[f];
          if (e && e.content !== files[f] && e.content !== now[f])
            edits[f] = { content: e.content, base: now[f] };
        }
        return Object.keys(edits).length === 0 ? null : { edits, baseHashes: r.hashes };
      });
      setStale(false);
      setRefused(null);
      // What the server wrote (only the keys the form owns), and the list's summary of it.
      void qc.invalidateQueries({ queryKey, exact: true });
      void qc.invalidateQueries({ queryKey: ["profiles"], exact: true });
      return r;
    },
    [draft, files, mutateAsync, name, qc],
  );

  const reload = useCallback(async () => {
    // Throws when the files can't be read now: the edits stay.
    await qc.fetchQuery({ ...profileConfigQueryOptions(name), staleTime: 0 });
    settle();
  }, [qc, name, settle]);

  const actions = useMemo(
    () => ({ setFile, setYaml, discard: settle, save, reload }),
    [setFile, setYaml, settle, save, reload],
  );
  const issues = refused ?? data?.issues ?? NO_ISSUES;
  const bundledSkills = data?.bundledSkills ?? NO_NAMES;
  const host = data?.host;
  const state = useMemo(
    () => ({
      files,
      saved: loaded,
      dirty,
      issues,
      effective: null,
      status: null,
      changes: NO_NAMES as string[],
      bundledSkills: bundledSkills as string[],
      capabilities,
      host,
    }),
    [files, loaded, dirty, issues, bundledSkills, capabilities, host],
  );
  const meta = useMemo(() => ({ saving: isPending, stale }), [isPending, stale]);
  return useMemo(() => ({ state, actions, meta }), [state, actions, meta]);
}
