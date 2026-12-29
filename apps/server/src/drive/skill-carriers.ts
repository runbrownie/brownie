import type { AgentConfigStore } from "../agents/config-store.ts";
import { DEFAULT_KIT } from "../kits/carries.ts";
import type { KitIndex } from "../kits/kit-index.ts";
import type { LibraryIndex } from "../library/library-index.ts";
import type { SkillCarrier } from "./acl-sync.ts";
import { callFailure, type DriveClient, DriveError, noAnswer } from "./client.ts";

const MB = 1024 * 1024;

/** An upload's limit: 10 s, and 1 s more for each MB. */
const uploadLimitMs = (bytes: number) => 10_000 + Math.ceil((bytes / MB) * 1000);

/** The upload's error, with the file (its path has the skill's name) and its size: the log and a failed start show it. */
const uploadFailure = (err: unknown, path: string, bytes: number) =>
  err instanceof DriveError
    ? new DriveError(
        err.status,
        err.code,
        `Uploading the skill file ${path} (${(bytes / MB).toFixed(1)} MB) failed: ${err.message}`,
        { cause: err },
      )
    : err;

/**
 * `base`, whose calls each have a time limit, for one `read` at a time. Once a call gets no answer, that read's later
 * calls fail at once and the read fails with it: the stores take a failed call for "nothing there", so it would go on,
 * one limit per call, and answer something wrong. A `readStream` answers at the headers, so an error of its body later
 * counts as well. The read's only writes are the uploads of changed skill files (`LibraryIndex`), each with a limit by its
 * file's size.
 */
export function answeredReads(base: DriveClient): {
  drive: DriveClient;
  read<T>(fn: () => Promise<T>): Promise<T>;
} {
  let lost: { err: unknown } | undefined;
  const upload: DriveClient["write"] = async (path, body, o) => {
    if (!Buffer.isBuffer(body)) return base.write(path, body, o);
    const timeoutMs = uploadLimitMs(body.length);
    return base.write(path, body, { ...o, timeoutMs }).catch((err) => {
      throw uploadFailure(err, path, body.length);
    });
  };
  const drive = new Proxy(base, {
    get(target, prop, receiver) {
      const value = prop === "write" ? upload : Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || prop === "as" || prop === "within") return value;
      return async (...args: unknown[]) => {
        if (lost) throw lost.err;
        try {
          const out = await value.apply(target, args);
          if (prop === "readStream")
            (out as Awaited<ReturnType<DriveClient["readStream"]>>)?.body.once("error", (err) => {
              lost ??= { err: callFailure(err) };
            });
          return out;
        } catch (err) {
          if (noAnswer(err)) lost ??= { err };
          throw err;
        }
      };
    },
  });
  return {
    drive,
    async read(fn) {
      lost = undefined;
      const out = await fn();
      // Set by the calls in `fn`, which the compiler can't see.
      const failed = lost as { err: unknown } | undefined;
      if (failed) throw failed.err;
      return out;
    },
  };
}

/**
 * Who has each shared skill (runners spec §7.3): for every live agent with a config, the skills its effective config reads
 * from the drive. A Library skill (listed by the agent or by one of its kits, `default` first) resolves to its folder
 * under `/library/<source id>/`; a skill a kit bundles is its folder under `/kits/<kit>/skills/`. An agent's own
 * bundled skills are inside its own folder, so they need no entry here. A kit or skill that doesn't resolve is skipped:
 * nobody gets access to a folder it can't start with.
 */
export function skillCarriers(d: {
  configs: Pick<AgentConfigStore, "all" | "bundledSkills">;
  kits: Pick<KitIndex, "peekLayer">;
  library: Pick<LibraryIndex, "resolveSkill">;
}): () => Promise<SkillCarrier[]> {
  return async () => {
    const byFolder = new Map<string, Set<string>>();
    const add = (folder: string, ref: string) => {
      const set = byFolder.get(folder) ?? new Set<string>();
      set.add(ref);
      byFolder.set(folder, set);
    };
    const layers = new Map<string, Awaited<ReturnType<KitIndex["peekLayer"]>> | null>();
    const layerOf = async (kit: string) => {
      if (!layers.has(kit)) layers.set(kit, await d.kits.peekLayer(kit).catch(() => null));
      return layers.get(kit) ?? null;
    };
    const resolved = new Map<string, string | null>();
    const folderOf = async (skill: string) => {
      if (!resolved.has(skill)) {
        const r = await d.library.resolveSkill(skill);
        resolved.set(skill, r.ok ? r.dir : null);
      }
      return resolved.get(skill) ?? null;
    };
    for (const { ref, yaml } of await d.configs.all({ live: true })) {
      if (!yaml) continue;
      // The last layer to define a name wins (spec §7.2): `default`, the kits as listed, then the agent's own.
      const winners = new Map<string, string | null>();
      for (const kit of [DEFAULT_KIT, ...yaml.kits]) {
        const layer = await layerOf(kit);
        if (!layer) continue;
        for (const s of layer.skills)
          winners.set(s.name, s.kind === "bundled" ? (s.dir ?? null) : await folderOf(s.name));
      }
      for (const name of await d.configs.bundledSkills(ref)) winners.set(name, null);
      for (const name of yaml.skills) winners.set(name, await folderOf(name));
      for (const folder of winners.values()) if (folder) add(folder, ref);
    }
    return [...byFolder].map(([folder, refs]) => ({ folder, refs: [...refs].sort() }));
  };
}
