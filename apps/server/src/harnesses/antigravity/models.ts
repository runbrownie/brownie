import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentRuntimeSpec,
  createAgyDriver,
  localTransport,
  silent,
  type Transport,
  type TransportFactory,
} from "@brownie/harness";
import { antigravityEfforts } from "@brownie/shared";
import type { ModelInfo } from "../types.ts";

/** How long a credential's list is kept (spec §10). */
const LIST_TTL_MS = 10 * 60_000;
/** How long the throwaway may take, from spawn to its session. */
const LIST_TIMEOUT_MS = 30_000;

/** The Antigravity credential a list runs with, by name: a key's value, or a sign-in's account (PR 5). */
export type AgyListCredential =
  | { name: string; kind: "api_key"; value: string }
  | { name: string; kind: "google"; accountKey: string };

/** Where a credential's list comes from: the one named (Configure's), or the team's first; undefined when none. */
export type AgyModelSource = {
  credential(name?: string): Promise<AgyListCredential | undefined>;
};

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

type SelectOption = {
  id: string;
  currentValue: unknown;
  options: { value: string; name: string }[];
};

/** One `select` config option of `session/new`'s answer. */
function optionOf(configOptions: unknown[], id: string): SelectOption | undefined {
  const o = configOptions.find((x) => isRec(x) && x.id === id);
  if (!isRec(o) || !Array.isArray(o.options)) return undefined;
  const options = o.options.flatMap((x) =>
    isRec(x) && typeof x.value === "string"
      ? [{ value: x.value, name: typeof x.name === "string" ? x.name : x.value }]
      : [],
  );
  return { id, currentValue: o.currentValue, options };
}

/** `configOptions` as the models we offer: the `model` options, each with the `thought_level` options as efforts. */
export function modelsOfConfigOptions(configOptions: unknown[]): ModelInfo[] {
  const model = optionOf(configOptions, "model");
  if (!model) return [];
  const thought = optionOf(configOptions, "thought_level");
  const efforts = thought?.options.map((o) => o.value) ?? [];
  const defaultEffort =
    typeof thought?.currentValue === "string" ? { defaultEffort: thought.currentValue } : {};
  return model.options.map((o) => ({
    id: o.value,
    label: o.name,
    efforts,
    ...defaultEffort,
    default: o.value === model.currentValue,
  }));
}

/** The transport, with the first answer that carries `configOptions` (`session/new`'s) handed to `seen`. */
function tapped(t: Transport, seen: (configOptions: unknown[]) => void): Transport {
  let found = false;
  async function* lines() {
    for await (const line of t.stdout) {
      if (!found) {
        try {
          const m: unknown = JSON.parse(line);
          if (isRec(m) && "id" in m && isRec(m.result) && Array.isArray(m.result.configOptions)) {
            found = true;
            seen(m.result.configOptions);
          }
        } catch {}
      }
      yield line;
    }
  }
  const stdout = lines();
  return {
    get pid() {
      return t.pid;
    },
    write: (l) => t.write(l),
    endInput: () => t.endInput(),
    stdout,
    stderr: t.stderr,
    exit: t.exit,
    terminate: () => t.terminate(),
    forceKill: () => t.forceKill(),
  };
}

/**
 * Spec §10: one throwaway `agy acp` in a fresh gemini dir: `initialize` (and `authenticate` for a key) →
 * `session/new` → `session/close`. No prompt is sent, so no token is spent, and the dir is deleted afterwards so no
 * empty session lands in any agent's history. `[]` on any failure. Only a key can list until the sign-in's token link
 * (PR 5).
 */
async function listModels(
  bin: string,
  c: AgyListCredential,
  transport: TransportFactory,
): Promise<ModelInfo[]> {
  if (c.kind !== "api_key") return [];
  const home = await mkdtemp(path.join(tmpdir(), "agy-models-"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let proc: ReturnType<ReturnType<typeof createAgyDriver>["start"]> | undefined;
  try {
    let options: unknown[] | undefined;
    const spec: AgentRuntimeSpec = {
      agentId: "agy-models",
      ref: "agy-models",
      cwd: home,
      bin,
      // Nothing of the server's: the gemini dir is the throwaway, HOME too, so no host state is read.
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        BROWNIE_AGY_HOME: home,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        GEMINI_API_KEY: c.value,
      },
      harness: { id: "antigravity", permissionMode: "auto" },
      mounts: [],
    };
    const p = createAgyDriver({ log: silent }).start(spec, {
      transport: (s, args) =>
        tapped(transport(s, args), (o) => {
          options = o;
        }),
    });
    proc = p;
    const started = (async () => {
      for await (const e of p.events) {
        if (e.type === "session_started") return true;
        if (e.type === "error" || e.type === "exited") return false;
      }
      return false;
    })();
    const timeout = new Promise<false>((r) => {
      timer = setTimeout(() => r(false), LIST_TIMEOUT_MS);
    });
    if (!(await Promise.race([started, timeout])) || !options) return [];
    return modelsOfConfigOptions(options);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    // `stop` sends `session/close` first.
    await proc?.stop({ graceMs: 1000, termWaitMs: 2000 }).catch(() => undefined);
    await proc?.forceKill().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * The model half of the Antigravity adapter (spec §10): a credential's list, kept 10 minutes per credential name (only
 * a non-empty one, so a failure is asked again). No credential: `[]`, and the picker shows "Antigravity default".
 * `efforts` reads the last list loaded.
 */
export function agyModelLister(o: {
  bin: string;
  source?: AgyModelSource;
  transport?: TransportFactory;
  now?: () => number;
}): {
  models(credential?: string): Promise<ModelInfo[]>;
  efforts(model?: string): readonly string[];
} {
  const now = o.now ?? Date.now;
  const transport = o.transport ?? localTransport;
  const kept = new Map<string, { at: number; list: ModelInfo[] }>();
  const pending = new Map<string, Promise<ModelInfo[]>>();
  let last: ModelInfo[] = [];
  const load = async (name?: string): Promise<ModelInfo[]> => {
    const c = await o.source?.credential(name).catch(() => undefined);
    if (!c) return [];
    const hit = kept.get(c.name);
    if (hit && now() - hit.at < LIST_TTL_MS) return hit.list;
    const run =
      pending.get(c.name) ?? listModels(o.bin, c, transport).finally(() => pending.delete(c.name));
    pending.set(c.name, run);
    const list = await run;
    if (list.length > 0) kept.set(c.name, { at: now(), list });
    return list;
  };
  return {
    models: async (name) => {
      const list = await load(name);
      if (list.length > 0) last = list;
      return list;
    },
    efforts: (model) =>
      antigravityEfforts(
        model === undefined ? last.find((m) => m.default) : last.find((m) => m.id === model),
      ),
  };
}
