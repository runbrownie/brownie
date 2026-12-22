import { PROXY_PASSWORD_REFUSED } from "@brownie/shared";
import { expect, test } from "vitest";
import { ProxyConfError, proxyPasswordProblem, renderProxyConf } from "./proxy-conf.ts";

test("renderProxyConf writes Port 8118, Listen 127.0.0.1, and `upstream socks5 alice:s3:cr#t@p.example.com:1080`", () => {
  const conf = renderProxyConf({
    scheme: "socks5",
    host: "p.example.com",
    port: 1080,
    username: "alice",
    password: "s3:cr#t",
  });
  expect(conf.split("\n")).toEqual([
    "Port 8118",
    "Listen 127.0.0.1",
    "Timeout 600",
    'PidFile "/tmp/tinyproxy.pid"',
    "upstream socks5 alice:s3:cr#t@p.example.com:1080",
    "",
  ]);
});

test("no credentials → `upstream http p:3128`", () => {
  const conf = renderProxyConf({ scheme: "http", host: "p", port: 3128 });
  expect(conf).toContain("\nupstream http p:3128\n");
  expect(conf).not.toContain("@");
});

test("a username without a password is refused (tinyproxy rejects `u@p:3128`: never write an invalid line)", () => {
  expect(() => renderProxyConf({ scheme: "http", host: "p", port: 3128, username: "u" })).toThrow(
    ProxyConfError,
  );
});

test("a bracketed IPv6 host is refused (tinyproxy can't parse it)", () => {
  expect(() => renderProxyConf({ scheme: "http", host: "[::1]", port: 3128 })).toThrow(
    ProxyConfError,
  );
});

test.each(["p@ss", 'p"ss', "p'ss", "p ss", "p\tss", "p\nupstream http evil:1"])(
  "a password with @, quotes or whitespace (%j) throws PROXY_PASSWORD_REFUSED",
  (pw) => {
    expect(proxyPasswordProblem(pw)).toBe(PROXY_PASSWORD_REFUSED);
    let thrown: unknown;
    try {
      renderProxyConf({ scheme: "socks5", host: "p", port: 1, username: "u", password: pw });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(PROXY_PASSWORD_REFUSED);
    // Never the value.
    expect(String((thrown as Error).message)).not.toContain(pw);
  },
);

test("a plain password has no problem", () => {
  expect(proxyPasswordProblem("s3:cr#t!%&")).toBeUndefined();
});

test("a username or host that could break the file is refused too", () => {
  expect(() => renderProxyConf({ scheme: "http", host: "p\nX", port: 1 })).toThrow();
  expect(() => renderProxyConf({ scheme: "http", host: "p", port: 1, username: "u v" })).toThrow();
});
