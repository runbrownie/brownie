import { describe, expect, test } from "vitest";
import { agentYamlSchema } from "./agent-config.ts";
import {
  browserConfigSchema,
  browserProxySchema,
  browserYamlSchema,
  normalizeBrowserUrl,
  PROXY_PASSWORD_REFUSED,
  proxyPasswordValueOk,
} from "./browser-config.ts";
import { parseProfileYaml } from "./profiles.ts";

const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message) ?? [];

describe("browserProxySchema", () => {
  test.each(["socks5://p.example.com:1080", "http://10.0.0.2:3128", "http://p.example.com:3128/"])(
    "accepts server %s",
    (server) => {
      expect(browserProxySchema.safeParse({ server }).success).toBe(true);
    },
  );

  test.each([
    ["https://p.example.com:443", "Use http:// or socks5:// for now"],
    ["https://x:1", "Use http:// or socks5:// for now"],
    ["ftp://x:1", "Use http:// or socks5://"],
    ["x:1", "Use http:// or socks5://"],
    ["socks5://x", "Add a port, like :1080"],
    ["http://u:p@x:1", "Put the username in its own field"],
    ["http://x:1/path", "Remove the path"],
    ["http://x:1?q", "Remove the path"],
  ])("refuses server %s with %s", (server, message) => {
    expect(messages(browserProxySchema.safeParse({ server }))).toEqual([message]);
  });

  test.each(["a@b", "a:b", "a b", 'a"b'])("refuses username %j", (username) => {
    expect(
      messages(browserProxySchema.safeParse({ server: "http://x:1", username, password: "pw" })),
    ).toEqual(["No @, :, quotes or spaces"]);
  });

  test("takes a username of up to 255 characters, and refuses 256 (spec §9)", () => {
    const parse = (n: number) =>
      browserProxySchema.safeParse({
        server: "http://x:1",
        username: "u".repeat(n),
        password: "pw",
      }).success;
    expect(parse(255)).toBe(true);
    expect(parse(256)).toBe(false);
  });

  test("takes a username and a password secret name", () => {
    expect(
      browserProxySchema.safeParse({ server: "http://x:1", username: "u", password: "proxy-pass" })
        .success,
    ).toBe(true);
  });

  test.each(["http://[::1]:3128", "socks5://[2001:db8::1]:1080"])(
    "refuses an IPv6 host %s: tinyproxy can't parse it",
    (server) => {
      expect(messages(browserProxySchema.safeParse({ server }))).toEqual([
        "IPv6 hosts aren't supported yet",
      ]);
    },
  );

  test("refuses a username without a password, on the password field (tinyproxy rejects `u@host`)", () => {
    const r = browserProxySchema.safeParse({ server: "http://x:1", username: "u" });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => [i.path, i.message])).toEqual([
      [["password"], "Add a password, or remove the username"],
    ]);
  });

  test("is strict", () => {
    expect(browserProxySchema.safeParse({ server: "http://x:1", extra: 1 }).success).toBe(false);
    expect(browserYamlSchema.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
  });
});

test.each([
  ["p@ss", false],
  ["s3:cr#t!", true],
  ["a b", false],
  ['a"b', false],
  ["a'b", false],
])("proxyPasswordValueOk(%j) is %s", (v, ok) => {
  expect(proxyPasswordValueOk(v)).toBe(ok);
});

test("PROXY_PASSWORD_REFUSED", () => {
  expect(PROXY_PASSWORD_REFUSED).toBe("The proxy password can't contain @, quotes or spaces");
});

describe("normalizeBrowserUrl", () => {
  test.each([
    [" example.com ", "https://example.com/"],
    ["example.com/a b?q=1 2", "https://example.com/a%20b?q=1%202"],
    ["http://a.b/c", "http://a.b/c"],
  ])("%j -> %s", (input, url) => {
    expect(normalizeBrowserUrl(input)).toEqual({ ok: true, url });
  });

  test.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "chrome://settings",
    "data:text/html,x",
    "about:blank",
    "view-source:https://a",
    "cats near me",
    "https://cats near me",
    "a b.com/path",
    "http://a%20b.com",
    "cats%20near",
  ])("refuses %j", (input) => {
    expect(normalizeBrowserUrl(input)).toEqual({ ok: false });
  });
});

describe("the browser key in the yaml schemas", () => {
  const base = { harness: "claude", runner: "this-machine-docker" };
  test("agent.yaml carries it, enabled defaulting to false", () => {
    const r = agentYamlSchema.safeParse({
      ...base,
      browser: { proxy: { server: "socks5://p.example.com:1080", username: "u", password: "pw" } },
    });
    expect(r.success).toBe(true);
    expect(r.data?.browser).toEqual({
      enabled: false,
      proxy: { scheme: "socks5", host: "p.example.com", port: 1080, username: "u", password: "pw" },
    });
    expect(
      agentYamlSchema.safeParse({ ...base, browser: { enabled: true } }).data?.browser,
    ).toEqual({ enabled: true });
  });
  test("agent.yaml without the key has no browser", () => {
    expect(agentYamlSchema.safeParse(base).data).not.toHaveProperty("browser");
  });
  test("profile.yaml carries it", () => {
    const r = parseProfileYaml("p", {
      description: "d",
      harness: "claude",
      browser: { enabled: true, proxy: { server: "http://10.0.0.2:3128" } },
    });
    expect(r.success).toBe(true);
    expect(r.data?.browser).toEqual({
      enabled: true,
      proxy: { scheme: "http", host: "10.0.0.2", port: 3128 },
    });
  });
  test("the stored shape takes http and socks5 only (v1, spec §9)", () => {
    const stored = (scheme: string) =>
      browserConfigSchema.safeParse({ enabled: true, proxy: { scheme, host: "p", port: 1 } })
        .success;
    expect(stored("http")).toBe(true);
    expect(stored("socks5")).toBe(true);
    expect(stored("https")).toBe(false);
  });
  test("a bad proxy fails the file", () => {
    expect(
      messages(
        agentYamlSchema.safeParse({ ...base, browser: { proxy: { server: "socks5://x" } } }),
      ),
    ).toContain("Add a port, like :1080");
  });
});
