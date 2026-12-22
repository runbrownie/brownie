import { describe, expect, test } from "vitest";
import { agentYamlSchema } from "./agent-config.ts";
import { dockerConfigSchema, dockerYamlSchema, toDockerConfig } from "./docker-config.ts";
import { parseProfileYaml } from "./profiles.ts";

const agentBase = { harness: "claude", runner: "this-machine-docker" };

describe("agent.yaml and profile.yaml parse docker.enabled, default off", () => {
  test("agent.yaml with docker.enabled true carries it on", () => {
    const r = agentYamlSchema.safeParse({ ...agentBase, docker: { enabled: true } });
    expect(r.success).toBe(true);
    expect(r.data?.docker).toEqual({ enabled: true });
  });

  test("agent.yaml with an empty docker key is off", () => {
    const r = agentYamlSchema.safeParse({ ...agentBase, docker: {} });
    expect(r.success).toBe(true);
    expect(r.data?.docker).toEqual({ enabled: false });
  });

  test("agent.yaml without the key has no docker setting, which is off", () => {
    const r = agentYamlSchema.safeParse(agentBase);
    expect(r.success).toBe(true);
    expect(r.data).not.toHaveProperty("docker");
  });

  test("profile.yaml carries docker.enabled", () => {
    const r = parseProfileYaml("p", {
      description: "d",
      harness: "claude",
      docker: { enabled: true },
    });
    expect(r.success).toBe(true);
    expect(r.data?.docker).toEqual({ enabled: true });
  });

  test("profile.yaml with an empty docker key is off", () => {
    const r = parseProfileYaml("p", { description: "d", harness: "claude", docker: {} });
    expect(r.success).toBe(true);
    expect(r.data?.docker).toEqual({ enabled: false });
  });

  test("an unknown key under docker is refused", () => {
    const r = agentYamlSchema.safeParse({
      ...agentBase,
      docker: { enabled: true, privileged: true },
    });
    expect(r.success).toBe(false);
  });

  test("a non-boolean enabled is refused", () => {
    expect(dockerYamlSchema.safeParse({ enabled: "yes" }).success).toBe(false);
  });

  test("toDockerConfig turns an absent setting into off", () => {
    expect(toDockerConfig(undefined)).toEqual({ enabled: false });
    expect(dockerConfigSchema.parse(toDockerConfig({ enabled: true }))).toEqual({ enabled: true });
  });
});
