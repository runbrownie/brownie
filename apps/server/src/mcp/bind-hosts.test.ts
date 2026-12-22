import { expect, test } from "vitest";
import { inCidr, resolveAgentBindHosts } from "./bind-hosts.ts";

const ifaces = (addr?: string) =>
  ({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    ...(addr ? { docker0: [{ address: addr, family: "IPv4", internal: false }] } : {}),
  }) as never;
const warn: string[] = [];
const base = { localAllowed: true, warn: (m: string) => warn.push(m) };

test("the default binds loopback alone, with no warning: Docker agents come through the relay's socket", () => {
  warn.length = 0;
  expect(resolveAgentBindHosts({ ...base, interfaces: ifaces("172.17.0.1") })).toEqual({
    hosts: ["127.0.0.1"],
    allowedSources: ["127.0.0.0/8", "::1/128"],
  });
  expect(warn).toEqual([]);
});
test("the Docker bridge gateway is never bound or allowed by default", () => {
  const { hosts, allowedSources } = resolveAgentBindHosts({
    ...base,
    interfaces: ifaces("172.17.0.1"),
  });
  expect(hosts).not.toContain("172.17.0.1");
  expect(allowedSources.some((c) => inCidr("172.17.0.2", c))).toBe(false);
  expect(hosts).not.toContain("0.0.0.0");
  expect(hosts).not.toContain("::");
});
test("on macOS the relay's forward, which Docker's VM hands to the host's loopback, passes the source check", () => {
  const { allowedSources } = resolveAgentBindHosts({ ...base, interfaces: ifaces() });
  for (const source of ["127.0.0.1", "::ffff:127.0.0.1", "::1"])
    expect(allowedSources.some((c) => inCidr(source, c))).toBe(true);
});
test("an override address allows its interface's network, not a /32", () => {
  const nets = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, cidr: "127.0.0.1/8" }],
    docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false, cidr: "172.17.0.1/16" }],
  } as never;
  const resolved = resolveAgentBindHosts({
    ...base,

    override: ["127.0.0.1", "172.17.0.1"],
    interfaces: nets,
  });
  expect(resolved).toEqual({
    hosts: ["127.0.0.1", "172.17.0.1"],
    allowedSources: ["127.0.0.0/8", "::1/128", "172.17.0.0/16"],
  });
  expect(resolved.allowedSources.some((c) => inCidr("172.17.99.99", c))).toBe(true);
  expect(resolved.allowedSources.some((c) => inCidr("172.18.0.1", c))).toBe(false);
});
test("an explicit 0.0.0.0 override accepts any source and warns once", () => {
  warn.length = 0;
  const r = resolveAgentBindHosts({
    ...base,

    override: ["0.0.0.0"],
    interfaces: ifaces(),
  });
  expect(r).toEqual({
    hosts: ["0.0.0.0"],
    allowedSources: ["0.0.0.0/0", "::/0"],
  });
  expect(warn).toEqual([
    "agent listener is reachable on all interfaces; the token is the only protection",
  ]);
});
test("the override replaces the list; local runtime needs a loopback in it", () => {
  expect(
    resolveAgentBindHosts({
      ...base,
      override: ["127.0.0.1", "10.0.0.5"],
      interfaces: ifaces(),
    }).hosts,
  ).toEqual(["127.0.0.1", "10.0.0.5"]);
  expect(() =>
    resolveAgentBindHosts({
      ...base,
      override: ["10.0.0.5"],
      interfaces: ifaces(),
    }),
  ).toThrow(/127\.0\.0\.1/);
  expect(
    resolveAgentBindHosts({
      ...base,
      localAllowed: false,
      override: ["10.0.0.5"],
      interfaces: ifaces(),
    }).hosts,
  ).toEqual(["10.0.0.5"]);
});
test("local runtime needs 127.0.0.1 itself: local agents are handed http://127.0.0.1:<port>/mcp", () => {
  for (const override of [["::1"], ["127.0.0.2"], ["::1", "10.0.0.5"]]) {
    expect(() => resolveAgentBindHosts({ ...base, override, interfaces: ifaces() })).toThrow(
      /127\.0\.0\.1/,
    );
  }
  for (const override of [["0.0.0.0"], ["::"], ["::1", "127.0.0.1"]]) {
    expect(resolveAgentBindHosts({ ...base, override, interfaces: ifaces() }).hosts).toEqual(
      override,
    );
  }
});
test("a wildcard next to another address, or a duplicate, is a config error", () => {
  for (const override of [
    ["127.0.0.1", "0.0.0.0"],
    ["127.0.0.1", "::"],
    ["0.0.0.0", "::"],
    ["127.0.0.1", "127.0.0.1"],
  ]) {
    expect(() => resolveAgentBindHosts({ ...base, override, interfaces: ifaces() })).toThrow(
      /BROWNIE_AGENT_HOST/,
    );
  }
});
test("inCidr handles IPv4-mapped addresses and rejects dotted-tail lookalikes", () => {
  expect(inCidr("::ffff:172.17.0.9", "172.17.0.0/16")).toBe(true);
  expect(inCidr("::ffff:172.18.0.9", "172.17.0.0/16")).toBe(false);
  expect(inCidr("::ffff:127.0.0.1", "127.0.0.0/8")).toBe(true);
  expect(inCidr("::1", "::1/128")).toBe(true);
  expect(inCidr("::1.0.0.0", "::1/128")).toBe(false);
  expect(inCidr("::1.0.0.0", "127.0.0.0/8")).toBe(false);
  expect(inCidr("10.1.2.3", "::/0")).toBe(false);
});
