import {
  type AgentConfigFile,
  ApiError,
  type KitDetail,
  type KitFile,
  type ProfileIssue,
  type PutKitFilesBody,
  profileIssueSchema,
} from "@brownie/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { z } from "zod";
import type { ConfigDraft } from "@/features/config/use-config-draft";
import { writeYamlRecord } from "@/features/config/yaml-record";
import { kitQueryOptions, kitsQueryOptions, putKitFiles } from "./api";

type Rec = Record<string, unknown>;
type FileState = { content: string; hash: string | null };
/** One edited file: its text, and the file as it was read when the edit started (what a save is checked against). */
type FileEdit = { content: string; base: FileState };
type Edits = Partial<Record<KitFile, FileEdit>>;

export type KitDraft = ConfigDraft<KitDetail>;

/**
 * The form's files are an agent's (`agent.yaml`, `mcp.json`): a kit's kit.yaml is read into the yaml slot, so the
 * capability sections bind to it unchanged. A kit has no persona.md or settings.json.
 */
export const SLOT_OF: Record<KitFile, AgentConfigFile> = {
  "kit.yaml": "agent.yaml",
  "mcp.json": "mcp.json",
};
const KIT_OF: Partial<Record<AgentConfigFile, KitFile>> = {
  "agent.yaml": "kit.yaml",
  "mcp.json": "mcp.json",
};
const KIT_FILES: readonly KitFile[] = ["kit.yaml", "mcp.json"];
const NO_EDITS: Edits = {};
const NO_NAMES: string[] = [];
const issuesBody = z.object({ issues: z.array(profileIssueSchema) });

const read = (kit: KitDetail, f: KitFile): FileState => {
  const s = kit.files.find((x) => x.file === f);
  return { content: s?.content ?? "", hash: s?.hash ?? null };
};

/** A kit's issues as the form's (a kit's files are among the issue files the form maps). */
const asIssues = (kit: KitDetail) => kit.issues as readonly ProfileIssue[];

/**
 * The kit editor's one draft of kit.yaml and mcp.json (spec §13.0, §13.6), shared by the Configuration tab and the
 * raw tabs, shaped as the agent's (`ConfigDraft`) so the kit form uses the same sections. Each edited file keeps the
 * hash it was read at; a save sends only the edited files (`PUT /api/kits/:name/files`, all or none). A 409
 * `config_stale` is `meta.stale` and Reload drops the edits (nothing is merged); a 400 with issues is `state.issues`.
 */
export function useKitDraft(kit: KitDetail): KitDraft {
  const name = kit.name;
  const qc = useQueryClient();
  const { mutateAsync, isPending } = useMutation({
    mutationKey: ["kit", name, "save"],
    mutationFn: (files: PutKitFilesBody["files"]) => putKitFiles(name, files),
  });
  const [edits, setEdits] = useState<Edits>(NO_EDITS);
  const [stale, setStale] = useState(false);
  const [refused, setRefused] = useState<readonly ProfileIssue[] | null>(null);

  const files = useMemo(() => {
    const out: Record<AgentConfigFile, string> = {
      "agent.yaml": "",
      "persona.md": "",
      "settings.json": "",
      "mcp.json": "",
      "codex.toml": "",
      "antigravity.json": "",
    };
    for (const f of KIT_FILES) out[SLOT_OF[f]] = edits[f]?.content ?? read(kit, f).content;
    return out;
  }, [edits, kit]);
  const dirty = useMemo(
    () => new Set(KIT_FILES.filter((f) => edits[f] !== undefined).map((f) => SLOT_OF[f])),
    [edits],
  );

  const setFile = useCallback(
    (slot: AgentConfigFile, next: (prev: string) => string) => {
      const f = KIT_OF[slot];
      if (!f) return;
      setEdits((prev) => {
        const base = prev[f]?.base ?? read(kit, f);
        const content = next(prev[f]?.content ?? base.content);
        const { [f]: _was, ...rest } = prev;
        return content === base.content ? rest : { ...rest, [f]: { content, base } };
      });
    },
    [kit],
  );
  const setYaml = useCallback(
    (update: (prev: Rec) => Rec) => setFile("agent.yaml", (text) => writeYamlRecord(text, update)),
    [setFile],
  );

  const settle = useCallback(() => {
    setEdits(NO_EDITS);
    setStale(false);
    setRefused(null);
  }, []);

  const save = useCallback(async () => {
    const sent: PutKitFilesBody["files"] = {};
    for (const f of KIT_FILES) {
      const e = edits[f];
      if (e) sent[f] = { content: e.content, baseHash: e.base.hash };
    }
    if (Object.keys(sent).length === 0) return null;
    let saved: KitDetail;
    try {
      saved = await mutateAsync(sent);
    } catch (e) {
      if (e instanceof ApiError && e.code === "config_stale") {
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
    // Same tick: the saved detail lands in the cache as the sent edits leave the draft. An edit made while the save
    // was in flight stays, based on the saved file and its new hash.
    qc.setQueryData(kitQueryOptions(name).queryKey, saved);
    setEdits((prev) => {
      const out: Edits = {};
      for (const f of KIT_FILES) {
        const e = prev[f];
        const was = sent[f]?.content;
        if (!e || e.content === was) continue;
        const base = read(saved, f);
        if (e.content !== base.content) out[f] = { content: e.content, base };
      }
      return out;
    });
    setStale(false);
    setRefused(null);
    // The list's summary (display name, description, issues).
    void qc.invalidateQueries({ queryKey: kitsQueryOptions.queryKey, exact: true });
    return saved;
  }, [edits, mutateAsync, name, qc]);

  const reload = useCallback(async () => {
    // Throws when the kit can't be read now: the edits stay.
    await qc.fetchQuery({ ...kitQueryOptions(name), staleTime: 0 });
    settle();
  }, [qc, name, settle]);

  const actions = useMemo(
    () => ({ setFile, setYaml, discard: settle, save, reload }),
    [setFile, setYaml, settle, save, reload],
  );
  const issues = refused ?? asIssues(kit);
  const state = useMemo(
    () => ({
      files,
      dirty,
      issues,
      effective: null,
      status: null,
      changes: NO_NAMES,
      bundledSkills: kit.bundledSkills,
      // A kit is one layer: it has no effective view of its own.
      capabilities: null,
    }),
    [files, dirty, issues, kit.bundledSkills],
  );
  const meta = useMemo(() => ({ saving: isPending, stale }), [isPending, stale]);
  return useMemo(() => ({ state, actions, meta }), [state, actions, meta]);
}
