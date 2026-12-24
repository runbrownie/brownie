import { ANTIGRAVITY, HARNESS_NOT_INSTALLED } from "@brownie/shared";
import { agyHomeOf } from "../../drive/layout.ts";
import type { HarnessAdapter } from "../types.ts";

const refusal = () => new Error(HARNESS_NOT_INSTALLED("Antigravity"));

/**
 * Antigravity before its adapter lands: registered so every harness union has it, and every start refuses with the
 * not-installed text. PR 4 deletes it.
 */
export function createAntigravityStubAdapter(bins: {
  host: string;
  docker: string;
}): HarnessAdapter {
  return {
    id: "antigravity",
    label: ANTIGRAVITY.label,
    binary: {
      name: "agy",
      host: bins.host,
      docker: bins.docker,
      imageLabel: "io.brownie.agy.version",
    },
    harnessCapabilities: ANTIGRAVITY.capabilities,
    preStartCommands: [],
    credentialKinds: ANTIGRAVITY.credentialKinds,
    configFiles: ANTIGRAVITY.configFiles,
    models: async () => [],
    efforts: () => [],
    deliverCredential: () => {
      throw refusal();
    },
    verifyCredential: async () => ({
      ok: false,
      kind: "unreachable",
      message: HARNESS_NOT_INSTALLED("Antigravity"),
    }),
    driver: {
      start: () => {
        throw refusal();
      },
    },
    prepareWorkspace: async () => {
      throw refusal();
    },
    processDir: agyHomeOf,
    contextFile: (processDir) => `${processDir}/AGENTS.md`,
    instructions: { notesBy: "inline" },
    isResumeUnrecoverable: () => false,
  };
}
