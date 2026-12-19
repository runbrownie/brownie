import { expect, test } from "vitest";
import { fieldForPath } from "./fields";

test("issue paths map to their field, with the item for a list row", () => {
  expect(fieldForPath("yaml.model")).toEqual({ field: "model" });
  expect(fieldForPath("yaml.warm_window_minutes")).toEqual({ field: "warmWindow" });
  expect(fieldForPath("yaml.env.GH_X")).toEqual({ field: "env", item: "GH_X" });
  expect(fieldForPath("yaml.secrets.1")).toEqual({ field: "envSecrets", item: "1" });
  expect(fieldForPath("yaml.may_spawn.0")).toEqual({ field: "maySpawn", item: "0" });
  expect(fieldForPath("mcp.mcpServers.github.env.TOKEN")).toEqual({
    field: "mcp",
    item: "github.env.TOKEN",
  });
  expect(fieldForPath("mcp.mcpServers.ctx.io.url")).toEqual({ field: "mcp", item: "ctx.io.url" });
  // The Browser setting's fields (browser spec §8.7): four segments deep for the proxy's.
  expect(fieldForPath("yaml.browser.enabled")).toEqual({ field: "browserEnabled" });
  expect(fieldForPath("yaml.browser.proxy.server")).toEqual({ field: "proxyServer" });
  expect(fieldForPath("yaml.browser.proxy.username")).toEqual({ field: "proxyUsername" });
  expect(fieldForPath("yaml.browser.proxy.password")).toEqual({ field: "proxyPassword" });
  expect(fieldForPath("yaml.browser.proxy")).toBeNull();
});

test("a path no field owns maps to nothing", () => {
  expect(fieldForPath("settings.hooks.PreToolUse.0")).toBeNull();
  expect(fieldForPath("settings.env.GH_X")).toBeNull();
  expect(fieldForPath("settings.permissions")).toBeNull();
  // Permission rules and trust notes have no field: they reach the issues block.
  expect(fieldForPath("settings.permissions.allow.3")).toBeNull();
  expect(fieldForPath("settings.autoMode.environment.0")).toBeNull();
  expect(fieldForPath("")).toBeNull();
  expect(fieldForPath("yaml.modelx")).toBeNull();
});
