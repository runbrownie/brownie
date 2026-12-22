import { type Capabilities, type Layer, resolveCapabilities } from "@brownie/shared";

/** The capabilities of an agent whose kits hold nothing: its own layer alone, through the one merge rule. */
export const ownCapabilities = (own: Partial<Omit<Layer, "source">> = {}): Capabilities =>
  resolveCapabilities([
    {
      source: { kind: "own" },
      env: {},
      secrets: {},
      git: {},
      mcpServers: {},
      skills: [],
      projects: [],
      ...own,
    },
  ]);
