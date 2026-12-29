import { SHELL_CONTRACT_VERSION } from "@brownie/shared";
import { describe, expect, test } from "vitest";
import { FrameUrlError, frameUrl, parseShellPath, shellPath } from "./frame-url.ts";

const embed = { shellOrigin: "https://web.runbrownie.com", v: 1 };

describe("frameUrl", () => {
  // T10: no path, route, deep link or notification URL may leave the server's origin.
  test.each([
    "//evil.example/x",
    "https://evil.example/",
    "https:evil.example",
    "https:/evil.example",
    "http://a.example/",
    "javascript:alert(1)",
    "data:text/html,x",
    "/\\evil.example",
    "\\\\evil.example",
    "\\/evil.example",
    "\t//evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    " //evil.example",
    "/%2f%2fevil.example",
    "/%2F/evil.example",
    "/%5cevil.example",
    "/%5Cevil.example",
    "/%252f%252fevil.example",
    "evil.example",
    "",
  ])("a path cannot leave the server's origin: %j", (path) => {
    expect(() => frameUrl("https://a.example", path, embed)).toThrow(FrameUrlError);
  });

  test("builds the framed URL with embed and version", () => {
    expect(
      frameUrl("https://a.example", "/inbox?tab=all#x", {
        shellOrigin: "https://web.runbrownie.com",
        v: 1,
      }).href,
    ).toBe("https://a.example/inbox?tab=all&embed=https%3A%2F%2Fweb.runbrownie.com&v=1#x");
  });

  test("a path's own embed and v are overwritten, never kept", () => {
    const url = frameUrl(
      "https://a.example",
      "/x?embed=https%3A%2F%2Fevil.example&v=9&embed=y&v=0",
      embed,
    );
    expect(url.searchParams.getAll("embed")).toEqual(["https://web.runbrownie.com"]);
    expect(url.searchParams.getAll("v")).toEqual(["1"]);
  });

  test("an encoded slash inside a path is kept on the origin", () => {
    const url = frameUrl("https://a.example", "/files/a%2Fb", embed);
    expect(url.origin).toBe("https://a.example");
    expect(url.pathname).toBe("/files/a%2Fb");
  });

  test("ports and the dev http origin stay on their origin", () => {
    expect(frameUrl("https://a.example:8443", "/", embed).href).toBe(
      "https://a.example:8443/?embed=https%3A%2F%2Fweb.runbrownie.com&v=1",
    );
    expect(frameUrl("http://localhost:3226", "/inbox", embed).origin).toBe("http://localhost:3226");
    expect(() => frameUrl("https://a.example:8443", "//a.example/", embed)).toThrow(FrameUrlError);
  });

  test.each([
    "https://a.example/",
    "a.example",
    "https://user@a.example",
    "null",
    "",
    "https://A.example",
  ])("the origin must be a canonical origin: %j", (origin) => {
    expect(() => frameUrl(origin, "/", embed)).toThrow(FrameUrlError);
  });

  test.each([
    { shellOrigin: "https://web.runbrownie.com/", v: 1 },
    { shellOrigin: "null", v: 1 },
    { shellOrigin: "https://web.runbrownie.com", v: 0 },
    { shellOrigin: "https://web.runbrownie.com", v: 1.5 },
    { shellOrigin: "https://web.runbrownie.com", v: SHELL_CONTRACT_VERSION + 1 },
  ])("the embed origin and version must be valid: %j", (bad) => {
    expect(() => frameUrl("https://a.example", "/", bad)).toThrow(FrameUrlError);
  });
});

describe("shellPath", () => {
  test("the mirrored path strips embed and v", () => {
    expect(
      shellPath(
        "a.example",
        "https://a.example/inbox?tab=all&embed=https%3A%2F%2Fweb.runbrownie.com&v=1#x",
      ),
    ).toBe("/w/a.example/inbox?tab=all#x");
  });

  test("it inverts frameUrl", () => {
    const framed = frameUrl("https://a.example:8443", "/tasks/T-1?q=a%20b&tab=all#c", embed);
    expect(shellPath("a.example:8443", framed)).toBe(
      "/w/a.example:8443/tasks/T-1?q=a%20b&tab=all#c",
    );
  });

  test("other parameters keep their encoding and order", () => {
    expect(shellPath("a.example", "https://a.example/?v=1&q=a+b&embed=x&ev=2&vv=3")).toBe(
      "/w/a.example/?q=a+b&ev=2&vv=3",
    );
    expect(shellPath("a.example", "https://a.example/x?embed=x&v=1")).toBe("/w/a.example/x");
    expect(shellPath("a.example", "https://a.example/x?%65mbed=x&v")).toBe("/w/a.example/x");
  });

  test("a server path resolves on the host's origin", () => {
    expect(shellPath("a.example", "/inbox?embed=x#y")).toBe("/w/a.example/inbox#y");
    expect(shellPath("localhost:3226", "http://localhost:3226/inbox")).toBe(
      "/w/localhost:3226/inbox",
    );
  });

  test.each([
    "https://evil.example/inbox",
    "http://a.example/inbox",
    "https://a.example:8443/inbox",
    "//evil.example/inbox",
    "https:evil.example",
    "/\\evil.example",
    "\t//evil.example",
    "/%2f%2fevil.example",
    "/%5cevil.example",
    "javascript:alert(1)",
    "inbox",
  ])("a URL off the host's origin is refused: %j", (url) => {
    expect(() => shellPath("a.example", url)).toThrow(FrameUrlError);
  });

  test("a URL object off the host's origin is refused", () => {
    expect(() => shellPath("a.example", new URL("https://evil.example/"))).toThrow(FrameUrlError);
    expect(() => shellPath("a.example", new URL("https://a.example//evil.example"))).toThrow(
      FrameUrlError,
    );
  });
});

describe("parseShellPath", () => {
  test("parses deep links", () => {
    expect(parseShellPath("/w/a.example:8443/tasks/T-1")).toEqual({
      host: "a.example:8443",
      path: "/tasks/T-1",
    });
    expect(parseShellPath("/add")).toBeNull();
  });

  test("a workspace alone opens at its root", () => {
    expect(parseShellPath("/w/a.example")).toEqual({ host: "a.example", path: "/" });
    expect(parseShellPath("/w/a.example/")).toEqual({ host: "a.example", path: "/" });
    expect(parseShellPath("/w/xn--bcher-kva.example/inbox")).toEqual({
      host: "xn--bcher-kva.example",
      path: "/inbox",
    });
  });

  test.each([
    "/",
    "/w",
    "/w/",
    "/w//evil.example",
    "/w/a.example//evil.example",
    "/w/a.example/%2f%2fevil.example",
    "/w/a.example/\\evil.example",
    "/w/A.example/inbox",
    "/w/a.example:443/inbox",
    "/w/user@a.example/inbox",
    "/w/a.example%2fevil/inbox",
    "/w/a.example./inbox",
    "/x/a.example/inbox",
  ])("refuses %j", (pathname) => {
    expect(parseShellPath(pathname)).toBeNull();
  });
});

describe("the dev localhost origin", () => {
  // Tests run as a dev build; `dev: false` is what a production build compiles to.
  const production = { dev: false };

  test("a production build refuses an http://localhost origin", () => {
    expect(() => frameUrl("http://localhost:3226", "/inbox", embed, production)).toThrow(
      FrameUrlError,
    );
    expect(() =>
      frameUrl(
        "https://a.example",
        "/",
        { shellOrigin: "http://localhost:3231", v: 1 },
        production,
      ),
    ).toThrow(FrameUrlError);
  });

  test("a production build refuses a localhost:<port> workspace key", () => {
    expect(() => shellPath("localhost:3226", "/inbox", production)).toThrow(FrameUrlError);
    expect(parseShellPath("/w/localhost:3226/inbox", production)).toBeNull();
    expect(parseShellPath("/w/localhost:3226/inbox")).toEqual({
      host: "localhost:3226",
      path: "/inbox",
    });
  });
});
