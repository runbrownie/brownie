import type { Db } from "@brownie/db";
import type { Layer } from "@brownie/shared";
import { ConfigReadModel } from "../../agents/config-read-model.ts";
import type { AgentConfigStore } from "../../agents/config-store.ts";
import { PolicyInputs } from "../../agents/policy-inputs.ts";
import type { DriveClient } from "../../drive/client.ts";
import { ApiError } from "../../errors.ts";
import type { LibraryIndex } from "../../library/library-index.ts";
import { thisMachineTestRunners } from "../../runners/testing/this-machine.ts";
import { KitIndex } from "../kit-index.ts";

type KitSpec = Partial<Omit<Layer, "source">> | "invalid";

/**
 * A stand-in for `KitIndex.layerOf` (the resolver's one kit read): `default` is an empty valid kit unless given, any
 * other kit must be given. A missing kit and an `"invalid"` one throw the real index's 409s.
 */
export function fakeKits(kits: Record<string, KitSpec> = {}): Pick<KitIndex, "layerOf"> {
  return {
    layerOf: async (name) => {
      const spec = name === "default" ? (kits.default ?? {}) : kits[name];
      if (spec === undefined)
        throw new ApiError(409, "kit_missing", `Kit ${name} no longer exists.`);
      if (spec === "invalid")
        throw new ApiError(409, "kit_invalid", `Kit ${name} has errors. Fix it in Kits.`);
      return {
        source: name === "default" ? { kind: "default" } : { kind: "kit", name },
        env: {},
        secrets: {},
        git: {},
        mcpServers: {},
        skills: [],
        projects: [],
        ...spec,
      };
    },
  };
}

/** For a `ConfigChanges` whose tests never save a kit: the lock runs `fn`, and kit reads are `fakeKits()`'s. */
export const noKitSaves: Pick<KitIndex, "withLock" | "peekLayer"> = {
  withLock: (_name, fn) => fn(),
  peekLayer: fakeKits().layerOf,
};

/** A stand-in for what a write validation reads of the kits: the valid ones and those a local-runtime agent carries. */
export function fakeKitRefs(
  o: { valid?: string[]; local?: string[] } = {},
): Pick<
  KitIndex,
  "validNames" | "indexedValidNames" | "locallyCarried" | "indexed" | "bundledSkillsOf"
> {
  return {
    // Every valid name is an empty kit; any other is missing (the profile index lists a missing kit's skills as none).
    indexed: async () => (o.valid ?? []).map((name) => ({ name, valid: true, config: {} })),
    bundledSkillsOf: async () => [],
    validNames: async () => new Set(o.valid ?? []),
    indexedValidNames: async () => new Set(o.valid ?? []),
    locallyCarried: async (names) => new Set(names.filter((n) => (o.local ?? []).includes(n))),
  };
}

/** A real `KitIndex` over a test database and a drive (no kits but `default`, created on its first read). */
export function testKitIndex(d: {
  db: Db;
  drive: DriveClient;
  library: Pick<LibraryIndex, "resolveSkill">;
  configs: Pick<AgentConfigStore, "all">;
  policy?: Pick<PolicyInputs, "sandboxedOf">;
}): KitIndex {
  return new KitIndex({
    db: d.db,
    drive: d.drive,
    library: d.library,
    readModel: new ConfigReadModel({ db: d.db, configs: d.configs }),
    policy: d.policy ?? new PolicyInputs({ runners: thisMachineTestRunners() }),
  });
}
