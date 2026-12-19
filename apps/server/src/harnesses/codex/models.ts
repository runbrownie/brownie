import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { CODEX, codexEfforts } from "@brownie/shared";
import type { ChatgptRefresh } from "../../credentials/chatgpt-refresh.ts";
import type { ModelInfo } from "../types.ts";
import type { CodexCaller } from "./sign-in/refresh-run.ts";

const TIMEOUT_MS = 10_000;

/** Per binary and its `codex --version` output: the list `model/list` gave (spec §13.6). Only a non-empty list is kept, so a failure retries. */
const byVersion = new Map<string, ModelInfo[]>();
/** The newest list per binary, for the synchronous `efforts` lookup. */
const latest = new Map<string, ModelInfo[]>();
const inFlight = new Map<string, Promise<ModelInfo[]>>();

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `codex --version` per binary for the process lifetime (a binary changes only with a restart); a failure is asked again. */
const versions = new Map<string, Promise<string | undefined>>();

function versionOf(bin: string): Promise<string | undefined> {
  const known = versions.get(bin);
  if (known) return known;
  const probe = new Promise<string | undefined>((resolve) => {
    execFile(bin, ["--version"], { timeout: TIMEOUT_MS, windowsHide: true }, (err, out) =>
      resolve(err ? undefined : String(out).trim() || undefined),
    );
  }).then((v) => {
    if (v === undefined) versions.delete(bin);
    return v;
  });
  versions.set(bin, probe);
  return probe;
}

/** One entry of `model/list`'s `data`; undefined when it isn't a model we can offer (malformed, or hidden). */
function modelOf(raw: unknown): ModelInfo | undefined {
  if (!isRec(raw) || typeof raw.id !== "string" || raw.hidden === true) return undefined;
  const efforts = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts.flatMap((e) =>
        isRec(e) && typeof e.reasoningEffort === "string" ? [e.reasoningEffort] : [],
      )
    : [];
  return {
    id: raw.id,
    label: typeof raw.displayName === "string" ? raw.displayName : raw.id,
    efforts,
    ...(typeof raw.defaultReasoningEffort === "string"
      ? { defaultEffort: raw.defaultReasoningEffort }
      : {}),
    default: raw.isDefault === true,
  };
}

/** `model/list`'s answer as the models we offer. */
function modelsOfList(out: unknown): ModelInfo[] {
  const data = isRec(out) && Array.isArray(out.data) ? out.data : [];
  return data.flatMap((m) => modelOf(m) ?? []);
}

/** Starts `app-server`, asks `model/list` once (it needs no key, F18) and kills the process. Never throws. */
async function listModels(bin: string): Promise<ModelInfo[]> {
  const home = await mkdtemp(path.join(tmpdir(), "codex-models-"));
  const child = spawn(bin, ["app-server"], {
    env: { PATH: process.env.PATH ?? "", CODEX_HOME: home },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const waiting = new Map<number, (r: unknown) => void>();
    const gone = new Promise<never>((_, reject) => {
      child.on("error", reject);
      child.on("close", () => reject(new Error("exited")));
      timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
    });
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const m: unknown = JSON.parse(line);
        if (isRec(m) && typeof m.id === "number" && "result" in m) waiting.get(m.id)?.(m.result);
      } catch {}
    });
    let next = 0;
    const call = (method: string, params: unknown) => {
      const id = ++next;
      const answer = new Promise<unknown>((r) => waiting.set(id, r));
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return Promise.race([answer, gone]);
    };
    await call("initialize", {
      clientInfo: { name: "brownie", title: "Brownie", version: "1" },
      capabilities: { experimentalApi: false },
    });
    child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
    return modelsOfList(await call("model/list", {}));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * The models Codex offers (spec §13.6): run once per binary version and cached in memory. A binary that doesn't
 * answer gives `[]` (and is asked again next time).
 */
export async function codexModels(bin: string): Promise<ModelInfo[]> {
  const version = await versionOf(bin);
  if (version === undefined) return [];
  const key = `${bin}\0${version}`;
  const hit = byVersion.get(key);
  if (hit) {
    latest.set(bin, hit);
    return hit;
  }
  const pending = inFlight.get(key) ?? listModels(bin).finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  const list = await pending;
  if (list.length > 0) {
    byVersion.set(key, list);
    latest.set(bin, list);
  }
  return list;
}

/** The efforts of `model` from the last list loaded for `bin`; no model: the default model's. Empty when unknown. */
export function codexEffortsOf(bin: string, model?: string): readonly string[] {
  const list = latest.get(bin) ?? [];
  const m = model === undefined ? list.find((x) => x.default) : list.find((x) => x.id === model);
  return codexEfforts(m);
}

const OPENAI_MODELS_URL = "https://api.openai.com/v1/models";
/** How long a ChatGPT sign-in's `model/list` may take, shorter than a refresh's: Configure waits on it. */
export const CHATGPT_LIST_TIMEOUT_MS = 30_000;
/** How long a credential's list is kept: a ChatGPT list starts a throwaway, so it isn't asked on every open. */
const LIST_TTL_MS = 60 * 60_000;

/** The Codex credential a model list runs with: an API key's value, or a ChatGPT sign-in's account. */
export type CodexListCredential =
  | { kind: "api_key"; value: string }
  | { kind: "chatgpt"; accountKey: string };

/** The id families Codex can run: chat and Responses models. */
const CODEX_FAMILY = /^(gpt-|o\d|codex-)/;
/** Ids in those families Codex still can't run as an agent's model. */
const NOT_FOR_CODEX = [
  "embedding",
  "tts",
  "whisper",
  "dall-e",
  "moderation",
  "-audio",
  "-realtime",
  "-transcribe",
  "image",
];

/** Whether an id from `GET /v1/models` is a model Codex can run (`gpt-*`, `o<digit>*`, `codex-*`, no audio/image/…). */
export function codexUsableId(id: string): boolean {
  return CODEX_FAMILY.test(id) && !NOT_FOR_CODEX.some((part) => id.includes(part));
}

/**
 * An API key's models (runners spec §12.3): the server's own `GET /v1/models`, no Codex, kept to the ids Codex can run
 * (`codexUsableId`). OpenAI answers ids only, so each model gets the harness's default efforts (`CODEX.efforts`) and
 * none is the default: no per-model efforts. A refusal or no answer is `[]`; nothing of the response or the error is
 * kept.
 */
export async function openAiModels(
  key: string,
  fetchFn: typeof fetch = fetch,
): Promise<ModelInfo[]> {
  try {
    const res = await fetchFn(OPENAI_MODELS_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) return [];
    const body = (await res.json()) as unknown;
    const data = isRec(body) && Array.isArray(body.data) ? body.data : [];
    return data.flatMap((m) =>
      isRec(m) && typeof m.id === "string" && codexUsableId(m.id)
        ? [{ id: m.id, label: m.id, efforts: [...CODEX.efforts], default: false }]
        : [],
    );
  } catch {
    return [];
  }
}

/**
 * A ChatGPT sign-in's models (runners spec §12.3): `app-server model/list` on a copy of the live account file, in a
 * throwaway container or on the host binary (`caller`, chosen as the refresh chooses). It runs under the account's
 * refresh lock, and a copy Codex refreshed on the way is written back in place with `If-Match`
 * (`ChatgptRefresh.runOnCopy`), so the one-time refresh token is never spent and thrown away. `[]` on any failure.
 */
export async function chatgptModels(
  d: { refresh: Pick<ChatgptRefresh, "runOnCopy">; caller: () => CodexCaller },
  accountKey: string,
): Promise<ModelInfo[]> {
  const listed = await d.refresh.runOnCopy(accountKey, async (auth) => {
    const r = await d.caller()(auth, "model/list", {}, { timeoutMs: CHATGPT_LIST_TIMEOUT_MS });
    // A failed call still hands back the copy: Codex may have refreshed it first.
    return { value: r.kind === "answered" ? modelsOfList(r.result) : [], copy: r.copy };
  });
  return listed ?? [];
}

/** Where a credential's list comes from. */
export type CodexModelSource = {
  /** The credential named (Configure's), or the team's first Codex credential; undefined: there is none. */
  credential(name?: string): Promise<CodexListCredential | undefined>;
  chatgpt(accountKey: string): Promise<ModelInfo[]>;
  fetch?: typeof fetch;
};

/**
 * The model half of the Codex adapter (spec §13.6, runners spec §12.3): a credential's list, kept an hour per
 * credential (only a non-empty one, so a failure is asked again). No credential at all: Codex's own list from the
 * host binary, which needs none (F18). `efforts` reads the last list loaded.
 */
export function codexModelLister(o: {
  bin: string;
  source?: CodexModelSource;
  now?: () => number;
}): {
  models(credential?: string): Promise<ModelInfo[]>;
  efforts(model?: string): readonly string[];
} {
  const now = o.now ?? Date.now;
  const kept = new Map<string, { at: number; list: ModelInfo[] }>();
  const pending = new Map<string, Promise<ModelInfo[]>>();
  let last: ModelInfo[] | undefined;
  const load = async (name?: string): Promise<ModelInfo[]> => {
    const c = o.source ? await o.source.credential(name).catch(() => undefined) : undefined;
    if (!o.source || !c) return codexModels(o.bin);
    const source = o.source;
    const key =
      c.kind === "api_key"
        ? `key:${createHash("sha256").update(c.value).digest("hex")}`
        : `chatgpt:${c.accountKey}`;
    const hit = kept.get(key);
    if (hit && now() - hit.at < LIST_TTL_MS) return hit.list;
    const run =
      pending.get(key) ??
      (c.kind === "api_key"
        ? openAiModels(c.value, source.fetch)
        : source.chatgpt(c.accountKey).catch(() => [])
      ).finally(() => pending.delete(key));
    pending.set(key, run);
    const list = await run;
    if (list.length > 0) kept.set(key, { at: now(), list });
    return list;
  };
  return {
    models: async (name) => {
      const list = await load(name);
      if (list.length > 0) last = list;
      return list;
    },
    efforts: (model) => {
      if (!last) return codexEffortsOf(o.bin, model);
      const m =
        model === undefined ? last.find((x) => x.default) : last.find((x) => x.id === model);
      return codexEfforts(m);
    },
  };
}
