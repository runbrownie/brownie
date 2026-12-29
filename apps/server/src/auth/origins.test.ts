import { expect, test } from "vitest";
import { loadConfig } from "../config.ts";
import { clientOrigins, isClientOrigin, ownOrigins, trustedOrigins } from "./origins.ts";

const env = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  BROWNIE_SECRET_KEY: "x".repeat(32),
  PUBLIC_URL: "https://factory.example/",
};

test("development trusts PUBLIC_URL's origin and DEV_WEB_ORIGIN as its own", () => {
  expect(ownOrigins(loadConfig(env))).toEqual(["https://factory.example", "http://localhost:5173"]);
});

test("production's own origin is only PUBLIC_URL's", () => {
  expect(ownOrigins(loadConfig({ ...env, NODE_ENV: "production" }))).toEqual([
    "https://factory.example",
  ]);
});

test("a client origin is trusted for better-auth but not for the WebSocket check", () => {
  const config = loadConfig({ ...env, BROWNIE_CLIENT_ORIGINS: "https://shell.example" });
  expect(clientOrigins(config)).toEqual(["https://shell.example"]);
  expect(trustedOrigins(config)).toContain("https://shell.example");
  expect(trustedOrigins(config)).toContain("https://factory.example");
  expect(ownOrigins(config)).not.toContain("https://shell.example");
});

test("trustedOrigins lists an origin that is both own and client once", () => {
  const config = loadConfig({ ...env, BROWNIE_CLIENT_ORIGINS: "https://factory.example" });
  expect(trustedOrigins(config)).toEqual(["https://factory.example", "http://localhost:5173"]);
});

test("with client origins off, trusted is own only", () => {
  const config = loadConfig({ ...env, BROWNIE_CLIENT_ORIGINS: "none" });
  expect(trustedOrigins(config)).toEqual(ownOrigins(config));
});

test("isClientOrigin is true for a listed origin and false for the server's own origin and for undefined", () => {
  const config = loadConfig(env);
  expect(isClientOrigin(config, "https://web.runbrownie.com")).toBe(true);
  expect(isClientOrigin(config, "https://factory.example")).toBe(false);
  expect(isClientOrigin(config, undefined)).toBe(false);
  expect(isClientOrigin(config, "https://web.runbrownie.com.evil.example")).toBe(false);
});
